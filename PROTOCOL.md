# DSH-REMOTE 协议(v2:中转为默认,P2P 备选)

yltech.store 网关做**配对 + 信令 + WS 中转**。数据链路两种,同构共用
vstream 帧格式:

- **中转(默认,2026-09-10 还原)**:vstream 帧经网关 WS 转发。P2P 在
  办公网(UDP 过滤)/蜂窝(无公网 IP)环境下不可用,中转是唯一可靠路径。
- **P2P 直连(备选)**:WebRTC DataChannel(SCTP/DTLS),流量不经服务器;
  信令面原样保留,网络条件允许时仍可用。

```
中转(默认):
手机 App ──wss /relay/client──→ 网关 DO ←─wss /relay/host(数据腿)── Mac 插件
                                  ↑ wss /relay/host(控制腿,常驻)───────┘

P2P(备选):
手机 App ──wss(signaling only)──→ 网关 ←─wss─ Mac 插件 dsh-mobile
   │                                    │
   └────────── WebRTC DataChannel(直连,流量不经服务器)──────┘
```

## 1. 信令(网关公开面,复用现有 TLS 反代)

WS 端点(均 JSON 文本帧):

| 端点 | 鉴权 | 说明 |
|---|---|---|
| `GET /signal/host?ticket=<jwt>` | host ticket(管理面签发) | Mac 常驻信令通道 |
| `GET /signal/client?token=<device-jwt>` | 设备令牌(配对签发) | 手机按需信令通道 |
| `GET /signal/caps` | 无 | 能力探测:`{"signaling":true,"ice":[...]}` |

**host ticket**:Mac 经管理面(公网 HTTPS + Bearer adminKey/租户钥)
`POST /admin/signal/ticket {"host":"<宿主路由键>"}` 获取,JWT claims
`{sub:"dsh-host", host, iat, exp}`(TTL 900s,Mac 每 5min 刷新)。
host = 宿主在网关的登记标识(如 `<主机名>.host`),仅作信令路由键,无隧道语义;
已登记宿主受租户归属仲裁(别家租户钥签不出它的 ticket,防宿主冒充)。

### 消息

- 手机→网关 `{"t":"connect"}`;网关按令牌绑定的 host 路由键
  (tokens.tunnel_host)找在线 host,找不到回
  `{"t":"error","error":"host-offline"}`;找到则生成 `sid`,回
  `{"t":"ack","sid":..,"ice":[...]}` 并向 host 转 `{"t":"offer-req","sid":..,"jti":..,"device":..}`。
- **Mac 是 offerer**(DataChannel 创建方):收到 offer-req 即建
  RTCPeerConnection + DataChannel `dsh`,等 ICE gathering 完成后发完整 offer
  (非 trickle);**手机是 answerer**:应用 offer 后 answer 由本地栈回调交付
  (libdatachannel 系:经 onLocalDescription;且其 answer 的 `a=setup` 为
  actpass,offerer 应用前需改写为 passive —— 两侧实现均已带此兼容)。
- 双向 SDP/ICE 统一封装:`{"t":"signal","sid":..,"data":{"type":"offer"|"answer"|"candidate",...}}`,
  网关按 sid 转发给对端。
- 任一侧断开 → 网关向对端发 `{"t":"bye","sid":..}`。
- 心跳:网关每 20s 发 `{"t":"ping"}`,客户端须回 `{"t":"pong"}`(实现层为
  DO 闹钟轮询全体套接字;**没有**「60s 静默掐断」计数 —— 网关只发不判)。

网关转发信令 JSON。**中转(§3,现默认链路)上业务字节经网关逐帧透传**;
「永不接触业务字节」只对 P2P 直连(DataChannel)成立—— 除非启用了 §5 的
端到端加密,中转链路的 confidentiality 信任边界包含网关。

## 2. DataChannel 虚拟流(vstream)

DataChannel `dsh`(ordered + reliable 默认)。二进制帧(**帧头 10 字节**,payload 从偏移 10 起):

```
magic   u8    = 0xD5
sid     u32   BE  虚拟流 id(发起侧分配;Mac 侧递增,手机侧递增,冲突不可能
                 —— 只有两侧各自的 OPEN 各自编号,帧方向已区分)
cmd     u8    1=OPEN 2=DATA 3=CLOSE 4=PING(保活,忽略)
len     u32   BE  payload 字节数
payload bytes
```

- DATA 帧 payload ≤ 16KB(SCTP 舒适区间,发送侧自行分片)。
- Mac 侧收到 OPEN → `net.connect(127.0.0.1:<dsh 端口>)` 起一条 TCP,
  双向泵;TCP 断 → 发 CLOSE。
- 手机侧:本地 `ServerSocket(127.0.0.1:0)`,每条 accepted 连接 = 一条
  vstream(OPEN→桥接)。App 的 baseUri = `http://127.0.0.1:<该端口>`,
  HttpClient/WS 零改动;Host 头天然 loopback,满足 dsh 信任围栏。

## 3. WS 中转(默认数据链路,2026-09-10 还原)

WS 端点(JSON 文本帧 + 二进制 vstream 帧,与信令同一 DO):

| 端点 | 鉴权 | 说明 |
|---|---|---|
| `GET /relay/host?ticket=<jwt>` | host ticket | Mac **控制腿**(常驻;无 rsid 参数) |
| `GET /relay/host?ticket=<jwt>&rsid=<id>` | host ticket + rsid 行归属 | Mac **数据腿**(每对手机一条) |
| `GET /relay/client?token=<device-jwt>&rsid=<id>` | 设备令牌 | 手机数据腿;rsid 由**手机生成**(`[A-Za-z0-9-]{8,64}`) |

配对流(全由手机发起,宿主被动):

1. Mac 控制腿常驻(票据鉴权同信令面;同 host key 新连接顶旧 1008)。
2. 手机带自生成 `rsid` 连 `/relay/client`;网关按令牌 tunnel_host 找
   在线控制腿:无 → 升级前 503 `host-offline`;有 → 落 `relay_pairs` 行
   (rsid→host_key,休眠安全)→ 手机回 `{"t":"ack"}` → 控制腿收
   `{"t":"relay-open","rsid":..,"jti":..,"device":..}`。
3. Mac 收 relay-open 即拨数据腿(`/relay/host?ticket&rsid`);网关校验
   rsid 行存在且归属本宿主(防跨宿主抢占)→ **双方**收 `{"t":"ready"}`。
4. ready 后:二进制消息 = vstream 帧(§2 同格式),网关逐帧透传
   (tag 即路由,零拷贝);每消息恰一帧(WS 消息边界与 DataChannel 同构)。

清理语义:

- 每代配对带随机 `gen`(relay_pairs 行 + 两侧数据腿 WS tag
  `relay-p|d:<rsid>@<gen>` 各存一份):手机异常重连**复用同 rsid** 时,
  accept 路径「删行 → 关旧腿 → 落新行」,旧腿迟到的 close 事件按代际
  仲裁 —— 行内 gen 与本腿 gen 不同代即忽略,**不会拆掉新代配对**
  (relay-rsid-race 根修,2026-09-12);跨代残帧按旧代 tag 路由,自然丢弃,
  不串染新代。
- 任一数据腿断(同代)→ 网关关对端 + 删行;手机重连拿**新 rsid** 从头走
  配对流。
- 控制腿断 **不拆**既有配对(票据刷新抖动无害);宿主真死则数据腿必同死
  自愈;半开配对由网关 20s 告警清扫(数据腿 90s 不建立即回收)。
- 心跳:与信令面共用(网关 20s ping,客户端回 pong)。
- 安全:手机腿 = 设备令牌(路由被 tokenRoute 锚死在配对宿主);数据腿 =
  ticket + rsid 行归属双重校验;网关对 vstream 帧内容不解析不落盘。

## 3.5 中转腿控制帧(crypto 协商)

数据腿上三类小 JSON 文本帧由网关**同代白名单转发**(其余文本帧不借道):

- 手机 → 宿主:`{"t":"crypto","v":1,"kid":"<8字符>"}`
- 宿主 → 手机:`{"t":"crypto-ok","v":1,"kid":".."}`(有匹配 PSK,双方转入密文)
- 宿主 → 手机:`{"t":"crypto-na"}`(无匹配 PSK,维持明文,面板警示)

## 4. 回退与安全

- 打洞失败(对称 NAT / UDP 被过滤)时直接走中转(默认);中转与 P2P 共用
  vstream 帧,手机侧本地代理与 Mac 侧泵对载体无感知。旧 HTTP 中转面
  (Host 改写直通 dsh)已由 /relay/* 取代,旧路径 410 指路。
- ICE 服务器(两侧来源不对称是现状):手机侧用网关 Worker env `ICE_SERVERS`
  (JSON 数组,含 `urls/username/credential`;空 = 公共 STUN)经 `/signal/caps`
  与 connect ack 下发;Mac 侧用插件 config `iceServers` / env
  `DSH_MOBILE_ICE_SERVERS`(本地 gather,不取网关下发)。
- 信令安全 = 设备令牌(手机)+ host ticket(管理面 ADMIN_KEY/租户钥签发,
  宿主归属仲裁);P2P 业务通道安全 = DTLS(WebRTC 强制);中转业务通道
  安全 = WSS(TLS 到网关)+ 网关→宿主 WSS;vstream 内容对网关不透明解析,
  未启用端到端加密时 **confidentiality 信任边界包含网关**(自部署时知悉)。

## 5. 中转端到端加密(2026-09-12 起,扫码配对默认启用)

PSK 经配对二维码 fragment **带外**分发(`#...&k=<32B b64url>`),永不落
网关/信令面;手输配对无带外通道,该设备中转保持明文(面板明示)。

- 密钥:每数据腿 HKDF-SHA256 派生方向子密钥(salt 绑 rsid):
  `c2h = HKDF(PSK,"dsh-relay-v1:"+rsid,"dsh-c2h")`、`h2c = ...(,"dsh-h2c")`。
- 封装:WS 二进制消息 = `[0x01][12B nonce][密文][16B GCM tag]`(AES-256-GCM);
  nonce = 4B 零 + u64 BE 计数器,每方向从 0 单调递增,收方严格校验连续
  (乱序/重放/篡改 = 断腿重连,新腿 = 新 rsid = 新子密钥)。
- 协商:§3.5 三类文本帧;宿主侧按 `kid = SHA-256(PSK) b64url 前 8 字符`
  查本机 PSK 簿(`~/.dsh/dsh-mobile-psks.json`,上限 8 条,多设备共存)。
- 互操作固定向量:`test/relay-crypto-vectors.json`(dsh-mobile 与
  singleman 双仓同源,Node 生成,Dart 解密+回加密对拍)。

## 6. 直连桥(LAN / Tailscale / ZeroTier 零中转,2026-10-29)

手机与宿主同处可达网络时的**第四条链路**:不经过任何网关与信令面,App 直接
以 `http://<桥地址>:<端口>` 为 base 走与 loopback 桌面完全同构的 cookie 链。

- 邀请:`dshapp-direct://connect?u=<桥地址 urlencode>&k=<32B b64url 钥匙>&l=<机器名>`
  (面板「直连桥」区生成 QR;格式钉在 `lib/direct-bridge.js buildInvite`)。
- 桥的不变量:① 每请求(HTTP 与 upgrade 一致)须带 `x-dshapp-direct: <钥匙>`
  头,缺/错一律 403 不转发;② `Host` 头改写为 `127.0.0.1:<dsh 实时端口>`
  (放行本插件管理面的 loopback 门);③ 钥匙头转发前剥除。
- 直连形态**无中转 E2E**(§5 的 PSK 层只作用于网关中转):Tailscale 链路
  安全性 = WireGuard;明文 LAN 安全性 = 门禁钥匙,仅防同网陌生邻居。
- App 侧条目 `directKey` 入主机簿(`x-dshapp-direct` 随全部 HTTP/WS),
  无网关令牌(删除即删,无吊销);`_withTunnel` 对直连条目跳过装配。

## 7. 宿主 cookie 链(宿主侧事实,dsh 0.3.0-rc.2 活体对拍,2026-12-16)

三条链路(loopback 桌面 / 网关中转 / 直连桥)在宿主眼里完全同构:请求到达宿主时
`Host` 恒为 `127.0.0.1:<dsh 实时端口>`(中转由网关改写,直连由桥改写)。

1. **取 launch token**:`GET /pair/api/auth-url`(无需 cookie;本插件路由显式
   `auth:'anonymous'`,自有 loopback Host + 同源 + 写操作专用头三重门)→
   `{ok:true,url:'http://127.0.0.1:<端口>/?token=<43 字符 b64url>'}`。
   宿主侧来源:`connection.authenticatedUrl` 已随 v0.2.2-rc.2 Token Provider 迁移删除,
   插件按需以 WebServer 为 thisArg 发 `webserver/entry-url` 事件,取 Token 插件
   追加的条目;无人贡献回 503。App **只取 token**,不用该 URL 的 authority。
2. **兑换 cookie**:App 对**自己的 base**(本地回环代理 / 直连桥地址)发
   `GET /?token=<token>` → `303 See Other` + `location: ./` +
   `set-cookie: dsh-auth-<sha256(authority) 的 b64url>=v1.<payload b64url>.<HMAC-SHA256 b64url>; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`
   (payload JSON:`{version:1, deviceKind, nonce, authority, issuedAt, expiresAt}`;
   `authority` = 宿主看到的 Host)。token 每宿主进程一个,重开 launch URL 即续签。
3. **鉴权**:`/api/*`(一元 RPC)与 `Upgrade /api/remote.mux`(唯一 WS)都认该
   cookie;无 cookie 一律 401。签名密钥存宿主 credentials,宿主重启不失效;
   每个登录一个 Peer,吊销走宿主「设备」页。

对照事实(v0.2.x → 0.3.0-rc.2):交换入口 `GET /?token=`、cookie 命名/格式(v1)
与 30 天有效期未变(上游 README:「Cookie formats and /connect remain」);v2 cookie
只属于 API 客户端走 `/connect` 的那条路(App 不用,每个 API Peer 仅一条 mux、
断开即吊销)。同 hostname 各端口各一枚 cookie,App 的 cookie 罐须按 authority 分桶
(现状如此)。
