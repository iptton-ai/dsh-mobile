# dsh-mobile(CF Worker 网关 + P2P)

DeepSeek Harness 的移动接入插件:网关(Cloudflare Worker,
[dsh-gateway-worker](https://github.com/iptton-ai/dsh-gateway-worker))只做
**配对 + WebRTC 信令**,业务流量全部手机 ↔ Mac 直连(DataChannel,DTLS
加密)—— 零中转、零隧道、零 ssh、零服务器。配合移动客户端
[DeepseekHarnessApp](https://github.com/iptton-ai/DeepseekHarnessApp) 使用。

```
手机 App ──wss(vstream 帧中转;扫码配对启用 E2E 加密)──→ CF Worker 网关
                                                              │
本插件(宿主)──────── wss(vstream 帧中转)──────────────────┘
   └── P2P DataChannel(备选直连:业务流量不经网关,网络允许时可用)
```

> 2026-09-10 起默认链路为**网关中转**(P2P 在办公网/蜂窝不可达,降为备选);
> 2026-09-12 起扫码配对默认启用**端到端加密**(PSK 经 QR 带外,网关只见
> 密文;协议与互操作向量见 PROTOCOL.md §5)。下文「零中转」「仅信令」等
> 段落为 P2P-only 时代历史描述,以 PROTOCOL.md 为准。

- **配对**:扫码/手输(双向亮码防抢注);设备令牌由 Worker 签发/吊销,
  令牌绑定的 host 路由键只是登记标识;
- **直连**:Mac 是 offerer;手机 `connect` → Worker 派 sid → offer/answer/
  ICE 经信令面交换 → DataChannel `dsh` 建立;
- **虚拟流**:DataChannel 上的 vstream 二进制帧(OPEN/DATA/CLOSE,
  16KB 分片)多路复用 TCP 字节流,Mac 侧落地 `127.0.0.1:<dsh web 端口>`;
  手机侧同样起本地回环代理 —— 两端 HTTP/WebSocket 栈零改动;
- **UI**:侧栏 foot「移动接入」dialog:P2P 状态(信令通道/活跃会话/
  虚拟流计数)+ 机器名 + 配对 + 设备管理(链路徽章)+ 安全事件横幅
  (配对/吊销 OS 通知与角标)。入口在本机可打通的页面可见:回环 http(s)
  源(`dsh web` 的浏览器页)与 dsh desktop 外壳(`dsh-app://app/`)都挂;
  局域网/公网源不挂(管理面只对 loopback 开放,见「安全模型」)。

协议细节(信令消息 + vstream 帧格式)见 [PROTOCOL.md](PROTOCOL.md)。

## 安装

前置:
- 网关 Worker 已部署(配对 + `/relay/*` 中转 + `/admin/*` 管理面);
- 手机 App 为走中转的版本(2026-09-10 起);
- 宿主 dsh **≥ 0.4.0-rc.1**(`package.json` 的 `engines.dsh`,0.3 起插件管理器据此
  拒载不兼容版本);0.1.7 ~ 0.3.x 宿主请用 dsh-mobile 0.3.0;
- 本地目录安装(link)时先在包内 `npm install`:宿主不替插件装 npm 依赖。

### 1. 装插件

本包声明了 `dsh.bundle.patch`(指向自带的 [cordis.patch.yml](cordis.patch.yml)),
因此它是一个**组合包**:标准安装命令(`dsh plugin add` / 桌面 App 插件页
**Add plugin**)装完即被 reconcile 自动登记进 profile `package.json` 的
`dsh.profile.bundles` 并启用;它自带的 patch 作为组合包层自动生效(禁用官方
自适应目录选择器 + 挂 browse 后端 + 插入 `dsh-mobile` 行;目录流的网页内浏览
面由本包 client.js 占位,见「上游兼容性 » 0.4.0-rc.1」)。

> **插件行开着却「不激活」(侧栏没有「移动接入」、App 连不上)先查包内依赖**:
> `add ./dsh-mobile` / Add plugin 选本地目录是 link 安装,`@deepseek-ai/schemastery`
> 与 `qrcode-generator` 必须在包内 `node_modules` 才解析得到;目录被清理过就
> `npm ci` 一次。这类加载失败不落盘(宿主 stderr 只留在 Electron 主进程内存),
> 插件页只表现为开关是开的。自检:
> `ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" -e "import('file://<插件目录>/lib/index.js')"`。

**`dsh web` / 其他 CLI profile(dsh 0.1.7+ 与 0.2.x 同一命令):**

```bash
dsh plugin --profile web add github:iptton-ai/dsh-mobile   # 或本地目录: add ./dsh-mobile
```

**DeepSeek Harness 桌面 App(desktop profile,0.2.x / 0.3.x):** desktop profile 被
Electron 独占,外部 `dsh` 二进制会被拒(profile "desktop" is managed
exclusively by the Electron application);用 App 自带的 CLI 入口(以
ELECTRON_RUN_AS_NODE 跑 asar 里的 desktop-host cli.js,自带钉版 pnpm):

```bash
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js" \
  plugin --profile desktop add /path/to/dsh-mobile
```

装完重启桌面 App(窗口的模块清单是启动快照,模块根不走 HMR)。也可以在
App 的「插件」页直接 Add plugin / 打开开关,效果等价(同一套
plugin-manager reconcile)。

> 老文档让人**手工合并 insert 段** —— 现在不需要了,照做反而会让同一批 id 在
> 组合树里出现两次。已经手工合并过的,见第 2 步的迁移说明。

> **报 `ERR_PNPM_ADDING_TO_ROOT`?** profile 目录里已有 `pnpm-workspace.yaml`
> (比如已跑过一次 approve-builds),pnpm 会把它当 workspace、拒绝把依赖加到
> workspace root。两个解法任选:
> ① 命令尾追加 `-w`(dsh 转发器原样透传参数);
> ② 在 profile 的 `pnpm-workspace.yaml` 加一行 `ignoreWorkspaceRootCheck: true`
>    后重跑原命令(以后 add/update 其他插件也不再问)。

### 2. 填 config

行结构由组合包自带的 patch 提供,**不需要手工合并 insert**。你只需要在 profile
自己的 `cordis.patch.yml` 里按 id 覆盖部署相关的 config(用户层在组合包层之后,
同一行的 config 以用户层为准):

```yaml
- id: dsh-mobile
  name: "dsh-mobile"
  config:
    gateway: https://dsh.example.com
    adminKey: '<ADMIN_KEY>'
```

键位见下节「配置」。插件页里 `dsh-mobile` 的开关如果没打开,打开它即可 ——
它就是 profile `package.json` 的 `dsh.profile.bundles` 里的 `dsh-mobile` 行。

> **已按旧文档手工合并过 patch?** 先删掉你自己 `cordis.patch.yml` 里那段
> `- insert:`(`directory-picker-browse` / `ui-directory-picker-browse` /
> `dsh-mobile`)和前面的 `- id: directory-picker / disabled: true`,只留上面这段
> id 覆盖的 config,再去插件页把 `dsh-mobile` 开关打开。否则同一批 id 会在组合树
> 里出现两次(`dsh --profile <name> --dump-config` 可见),宿主半边会被挂载两遍。

### 3. 重启宿主并验证

重启后(桌面 App 还需重启应用:窗口的模块清单是启动快照,模块根不走 HMR)
侧栏底部出现**「移动接入」**入口即装好。没出现时按序查:
① 组合包是否启用(插件页 Installed 组的 `dsh-mobile` 开关 / profile
   `package.json` 的 `dsh.profile.bundles`)+ config 是否填了 gateway;
② 宿主日志有无本插件报错;
③ 改完 patch/开关后是否重启了宿主。

## 配置

> **2026-10-05 起四项均可在面板直接编辑**:「移动接入」面板新增**「中转网关」区**
> (gateway + host 输入框),连同既有的「机器名」(label)与「管理密钥」(adminKey)
> 栏,保存在本机 dsh 用户设置、即时生效 —— **自布中转服务器的使用者全程无需碰
> cordis.patch.yml**。优先级:env `DSH_MOBILE_*` > 面板(settings)> 此处 config。
> 下方表格的 config 键仅作部署模板/回落位。

cordis.patch.yml 的 `dsh-mobile` 行 config(`DSH_MOBILE_*` 环境变量可覆盖):

| 键 | 说明 | 默认 |
|---|---|---|
| `gateway` | CF Worker 网关地址(如 `https://dsh.example.com`) | 必填 |
| `adminKey` | 管理密钥(部署 Worker 时的 ADMIN_KEY,≥16 字符)。**优先级:env `DSH_MOBILE_ADMIN_KEY` > 面板「管理密钥」栏(用户 settings)> 此处 config** —— config 是明文模板位,profile yml 常随 dotfiles 同步,能不用就不用 | 必填* |
| `host` | 宿主路由键(多宿主各占一个;仅登记标识,无隧道语义) | `<短主机名>.host` |
| `publicUrl` | 扫码落地页 | `<gateway>/pair` |
| `label` | 机器名(缺省 hostname;面板可改,持久化) | — |
| `iceServers` | ICE 服务器(JSON 数组字符串;缺省公共 STUN,无 TURN;只作用于 Mac 侧 gather,手机侧由网关 `ICE_SERVERS` 下发) | 公共 STUN |
| `directBridge` | **直连桥**开关(`on` = 监听;仅面板「直连桥」区启停,2026-10-29 起) | 关 |
| `directBridgePort` | 直连桥监听端口(1024-65535) | `47816` |
| `directBridgeHost` | 直连桥绑定地址(`0.0.0.0` = 全部网卡;可钉 Tailnet/内网 IP) | `0.0.0.0` |
| `directBridgeKey` | 直连桥钥匙(32B b64url;首启自动生成并持久化,经二维码带外分发) | 自动 |

### 直连桥(LAN / Tailscale / ZeroTier 零中转,2026-10-29)

手机与这台 Mac 同处可达网络(同一局域网,或同入 Tailscale/ZeroTier 虚拟网)时,
业务流量可以**完全不经任何网关**:面板「直连桥」区点「启用」,手机 App 扫面板
上的二维码(`dshapp-direct://connect?u=<桥地址>&k=<钥匙>&l=<机器名>`)即入簿
直连。要点:

- **桥做三件事**:钥匙门禁(每个请求须带 `x-dshapp-direct` 头,缺/错一律
  403)、Host 头改写为 `127.0.0.1:<dsh端口>`(放行本插件管理面的 loopback
  门)、转发到 dsh 的实时端口(dsh 重启漂移免疫);
- **安全边界**:直连形态无中转 E2E(PSK 层只存在于网关中转)。Tailscale
  链路由 WireGuard 加密;明文 LAN 的防护就是门禁钥匙(防同网陌生邻居),
  不承诺更多 —— 不信任所在网络时请走网关中转(扫码配对默认 E2E);
- 配对/切换/删除仍走 App 主机簿;直连条目无网关令牌,删除即删,无吊销步骤。

\* adminKey 三处任一有效即可;全缺时插件**不再拒绝加载**(2026-08-29 前
会在启动时 throw),配对/信令以运行时错误文案指路,面板「管理密钥」栏可补。

环境变量:`DSH_MOBILE_GATEWAY` / `DSH_MOBILE_ADMIN_KEY` / `DSH_MOBILE_HOST` /
`DSH_MOBILE_PUBLIC_URL` / `DSH_MOBILE_LABEL` / `DSH_MOBILE_ICE_SERVERS`

## 从中转版迁移

- 管理通道从「ssh 到网关服务器 loopback」换成「HTTPS+Bearer adminKey 直连
  Worker」:不再需要 `target`/`adminPort`,也不再依赖任何服务器与 ssh key;
- **adminKey 迁移(2026-08-29 修复)**:旧版在 webui「管理密钥」栏保存过的
  密钥存储在 dsh 用户 settings,升级后**自动沿用**(优先级 env > settings >
  config);此前一段时间(78974c0–6f1dd43)settings 值被静默忽略、缺 config
  即加载失败 —— 升级到本版后两个问题都不存在,面板密钥栏同步恢复;
- `remotePort`(服务器隧道口)→ `host`(路由键):多宿主仍各占一个,
  网关按它把手机信令路由到本宿主;
- 移除 ssh -R / cloudflared / Rust 网关 / CF Worker 中转面 / Web 远程访问
  (网关浏览器登录)/ 多租户免 ssh 通道 —— 服务器带宽占用归零;
- 旧(中转时代)配对的令牌绑定的是旧 tunnel_host,需重新配对一次。

打洞失败(对称 NAT 等)无 TURN 时连接失败;要 TURN 时给 `iceServers` 配
(或 Worker env `ICE_SERVERS`),经 `/signal/caps` 与 ack 下发。

## 安全模型

- 管理 API(`/pair/api/*`)仅接受 loopback Host + 同源三重门
  (Sec-Fetch-Site/Origin 双检、写操作强制 `x-dsh-mobile` 头、JSON 体限
  `application/json`);
- 网关管理面信任根 = ADMIN_KEY(Bearer);host ticket 为短时 JWT(900s);
- 业务通道安全 = DTLS(WebRTC 强制);信令安全 = 设备令牌 + ADMIN_KEY;
- 配对秘密只存在手机内存;令牌可随时吊销;安全事件(配对成交/吊销)
  OS 通知 + 面板横幅显性化。

## 端到端冒烟

```bash
npm install
GATEWAY=https://dsh.example.com ADMIN_KEY=<密钥> node tools/e2e-smoke.mjs   # 独立脚本模拟两侧
node tools/plugin-live-smoke.mjs                                            # 插件真实代码路径(读 /tmp/.dshgw_admin_key)
```

通过判据:消息经 P2P 通道原样返回(业务流量不经过 Worker)。

## 上游兼容性

**已适配 dsh `0.4.0-rc.1`(上一适配版 0.3.0-rc.2;2026-12-28。`engines.dsh: ^0.4.0-rc.1`,包版本 0.4.0)**。
0.4 对插件只有两处需要动:

- **版本门槛**:`engines.dsh` 从 `^0.3.0-rc.2` 提到 `^0.4.0-rc.1`;不改会被插件管理器以
  `incompatible-version` 直接拒载(行 enabled 却不激活)。
- **目录流槽位新增第四个**(v0.4.0-alpha.1「工作区拥有环境」):`@deepseek-ai/dsh-client-ui-workspace`
  用「编辑工作区」对话框取代重命名,并新增 `workspace.dialogs.directoryFlow` 槽位
  (「添加文件夹」入口)。本包禁用官方自适应选择器后需照它的浏览器半边一并占位 →
  `client.js` 的 `DIRECTORY_HOLES` 扩到 4 个;少占这个槽位时「编辑工作区 → 添加文件夹」
  不会出现。

其余触点逐项复核无变化:`webServer.register/port`、`webserver/entry-url` 事件、
`settings.update(entryId, patch)` + `loader/volatile-update`、`ctx.inject/effect`、
客户端 `__ModuleLoader__.load` + `slots.inject/register/registerFactory` 与
`sidebar.footer.action` 槽位。patch 里 `directory-picker` 禁用行与
`directory-picker-browse` 插入行在 0.4 组合树里 id 仍有效(web-app 常驻的
`ui-directory-picker-browse/native` 行只注册工厂,不占槽位)。

复验(2026-12-28,对桌面 App 自带 dsh 0.4.0-rc.1,全部 exit 0):

```bash
node --check lib/index.js && node --check lib/client.js   # 语法门
node tools/contract-smoke.mjs                             # 契约门 41 项
DSH_GLOBAL_ROOT=~/.dsh/host-tree/0.4.0-rc.1/node_modules ELECTRON_RUN_AS_NODE=1 \
  "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  tools/host-live-smoke.mjs                               # 真宿主门 14 项(0.4.0-rc.1)
node tools/client-guard-smoke.mjs                         # 客户端门 54 项(4 个目录流槽位)
node tools/crypto-vectors.mjs                             # 6 cases
node tools/direct-bridge-smoke.mjs                        # 18 项
node tools/teardown-guard-smoke.mjs                       # 3 项
```

活体(desktop profile 0.4.0-rc.1,plugin_manager `set_bundle dsh-mobile` 重组后):
`/pair/api/host` 200、`/pair/api/auth-url` 200 交付签名 URL、`/pair/api/label` 200
且 `editable:true`(entryId 在 0.4 仍解析到 `dsh-mobile`)。

---

### 历史:0.3.0-rc.2(上一适配版 0.2.1-rc.1;2026-12-16)

症状:升级后插件行「开关开着却不激活」,侧栏入口消失,App 取 auth-url 失败。
三处上游破坏面 + 一处环境坑:

- **路由默认鉴权**(v0.2.2-rc.2 Token Provider 迁移):WebServer 路由默认
  `auth:'required'`,未声明的路由把无 cookie 请求挡在 401/503 —— 而
  `/pair/api/auth-url` 恰恰要在 App 还没 cookie 时可达。→ `ws.register(route)`
  显式 `auth:'anonymous'`(管理面自有的 loopback Host + 同源 + 写操作专用头
  三重门不变)。
- **`connection.authenticatedUrl` 已删除**:launch token 只存在于 Token 插件
  (`@deepseek-ai/dsh-host-authentication-token`)的私有 WeakMap,对外唯一通道是
  `webserver/entry-url` 事件。→ `/api/auth-url` 改为按需以 WebServer 为 thisArg
  发该事件,从 entries 里挑「同 origin/pathname + 恰一个非空 token」的条目
  (镜像上游 `dsh-client-remote-connection.tokenLoginUrl`),不依赖启动期那一次
  发布的时序;无人贡献时回 503 明确报因。App 侧兑换链不变(`GET /?token=` →
  303 + `dsh-auth-<sha256>=v1.…`,authority 绑定,30 天),见 PROTOCOL.md §7。
- **目录选择器改常驻工厂**(v0.2.3-alpha.3):browse/native 两个浏览器面成了
  web-app 组合包的常驻行,只注册 Component Factory;目录流槽位的占位归自适应行
  的浏览器半边。本包禁用自适应行后没人占位,ui-workspace 会把「添加工作区」判为
  不可用。→ patch 删掉 `ui-directory-picker-browse` 插入行(与组合包自带行同 id
  重复,会让该 id 在插件页不可寻址),`client.js` 复刻其浏览器半边的 browse 分支:
  注册统一工厂 `directory.browser`(root,固定转发 `directory.browser.web`)+
  占三个 `directoryFlow` 槽位(0.4 起为四个);自适应行在位时(统一工厂已有定义)整体让位。
- **环境坑:插件目录缺 `node_modules`**(见「安装 » 1」)。link 安装时宿主不替
  插件装 npm 依赖,任一依赖解析不到,插件行就 enabled 而不激活,且无落盘日志。

客户端面核对无破坏:`__ModuleLoader__.load({id,factory})` + `require('react')`
(现 React 19;本插件只用 useState/useRef/createElement)+ `slots.inject/register`
与 `sidebar.footer.action` 槽位均在位;手写 bundle 无 `meta` 可省略。

复验(2026-12-16,对桌面 App 自带 dsh 0.3.0-rc.2,全部 exit 0):

```bash
node --check lib/index.js && node --check lib/client.js   # 语法门
node tools/contract-smoke.mjs                             # 契约门:mock 宿主跑真实 apply(),41 项(零网络)
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  tools/host-live-smoke.mjs                               # 真宿主门:已装 dsh 的真 cordis+WebServer,14 项(零外网;0.3 包要求 Node ≥24.22.3)
node tools/client-guard-smoke.mjs                         # 客户端门:入口可见性矩阵 + 目录流占位/让位,54 项(零网络)
node tools/crypto-vectors.mjs                             # E2E 加密向量自检,6 cases(零网络)
node tools/direct-bridge-smoke.mjs                        # 直连桥:真 TCP 三不变量,18 项(零外网)
node tools/teardown-guard-smoke.mjs                       # 宿主退出兜底门,3 项(零网络)
```

`host-live-smoke.mjs` 仍是升级后的第一道硬门:用**已装 dsh** 的真实
cordis/WebServer 跑本插件真实 apply(),真实 HTTP 逐项断言(真实 prefix 路由、
真实路由鉴权策略 —— 含「不声明 auth 的对照路由对无 cookie 请求 503」、真实 .port、
真实 `webserver/entry-url` 派发、管理面三重门、dispose 下线)。settings 与 Token
插件本体各拖一串持久化/Loader 依赖,给同形桩;settings 写面由 contract-smoke 覆盖。
桌面 App 的 dsh 包在 asar 里:先解包再指路径
(`npx @electron/asar extract "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar" /tmp/dsh-asar`
→ `DSH_GLOBAL_ROOT=/tmp/dsh-asar/dsh/node_modules`);不设则取 `npm root -g` 下的
`@deepseek-ai/dsh/node_modules`(残缺时直接报错)。

活体:桌面 App 不必重启 —— 插件页把 `dsh-mobile` 开关关再开(或 plugin_manager
`set_plugin`)即重组生效,随后 `curl -H 'Host: 127.0.0.1:<端口>' http://127.0.0.1:<端口>/pair/api/auth-url`
应回 `{"ok":true,"url":…/?token=…}`。仅首次装包需要重启 App(窗口的模块清单是
启动快照);重组后入口没出现就刷新窗口。

---

### 历史:0.1.6-alpha.2(上一记录版 0.1.6-alpha.1)

已核对 dsh **`0.1.6-alpha.2`**(上一记录版 `0.1.6-alpha.1`):本插件触点全部
兼容,**无代码改动**。上游这轮变化集中在本插件不触及的面:session-controller
client 半侧大重构(sessions service/projection 拆分,宿主 RPC schema 零变化)、
terminal-controller 新增 bindings/retention(纯增量 namespace)、新增
plugin-manager / office-to-pdf 两个 remote 挂载、client-modules 组合产物从
内容寻址改为 revision 寻址并支持包内懒加载 chunk(注册协议向后兼容:
`ClientBundleRegistration.chunk` 可选)、desktop boot 走 `dshDesktopBoot` 门控
(served web 路径不变)。逐面核对(对 alpha.1→alpha.2 全量 diff + 已装
alpha.2 安装体验证):

- **packages/api RPC schema** —— session-controller 改的是 client 半侧内部
  (宿主 contract sessions.ts 形状零变化);terminal-controller/workspace-files
  为纯增量或内部实现(readAll 改走 fs.readBytes,错误码不变);gateway/
  remotes 仅新增挂载,既有 namespace 零变化;settings-controller 仅版本号;
- **插件/extension 接口** —— `webServer.register({kind:'prefix'})`/`.port`
  getter(webserver src 零 diff)、`settings.register(ns, schema, {base})`、
  `connection.authenticatedUrl`、`dsh.client` 声明解析、
  `/plugins/<id>/client.js` 下发路由、`sidebar.footer.action` 槽位
  (ui-sidebar contract 在位):触点全部在位且形状一致。connection 新增
  `connection/request` waterfall 事件与 `streamBaseUrl` hook,均为可选增量;
- **cordis.patch 清单结构** —— vendor/loader 零 diff,`EntryOptions` 与
  `disabled`/`insert` 写法不变,`directory-picker-browse` 两包名不变,
  profile 合并块无需同步;
- **客户端协议** —— `__ModuleLoader__.load({id,factory})` + `require('react')`
  种子 + `slots.inject/register` 协议不变;`chunk` 字段为可选增量,
  既有单文件 bundle 注册不受影响。

复验(2026-09-16 实测,对真实 `@deepseek-ai/dsh@0.1.6-alpha.2` 宿主,全部
exit 0):

```bash
node --check lib/index.js && node --check lib/client.js   # 语法门
node tools/contract-smoke.mjs                             # 契约门:mock 宿主跑真实 apply(),18 项(零网络)
node tools/host-live-smoke.mjs                            # 真宿主门:已装 dsh 的 WebServer+FileSettingsProvider 起真实 HTTP,15 项(零外网)
node tools/crypto-vectors.mjs                             # E2E 加密向量自检,6 cases(零网络)
node tools/client-guard-smoke.mjs                         # 客户端门:入口可见性矩阵(回环/dsh-app 外壳挂,局域网/公网不挂),15 项(零网络)
node tools/teardown-guard-smoke.mjs                       # 宿主退出兜底门:断开 IPC 后兜底退出(桌面升级 teardown 回归),3 项(零网络)
```

`host-live-smoke.mjs` 是升级后的第一道硬门:用**已安装 dsh** 的真实
cordis/WebServer/settings 服务跑本插件真实 apply(),真实 HTTP 逐项断言
(真实 prefix 路由、真实 .port、settings 磁盘落盘、管理面三重门、dispose
下线)。connection 服务因拖 credentials 持久化不起真身,给形状桩。定位
已装 dsh 用 `DSH_GLOBAL_ROOT`,缺省 `npm root -g` 下的
`@deepseek-ai/dsh/node_modules`。**每次升级 dsh 先跑这四条**,再按需跑
上面的端到端冒烟。

---

### 历史:0.1.6-alpha.1(上一记录版 0.1.5-rc.2)

alpha 断层,变化量大但触点零变化,**无代码改动**:新增 terminal-controller /
permission-presets 两个 RPC namespace;vendor/loader Entry 大重构但
`apply(ctx, config)` 契约与 patch 清单写法不变;client-modules 双半边内部
重构(`dsh.client` 语义、client.js 下发、slot 协议不变);boot profile 行名
改 link 模式物化,升级后开一次 `dsh web` 确认 insert 行加载(已确认)。

### 历史:0.1.5-rc.2(上一记录版 0.1.5-rc.1)

本插件触点全部兼容,**无代码改动**。上游变化集中在自带 client UI 插件内部
(ui-message-feedback 提交语义重构、ui-primitives 图稿拆分、间距微调),
packages/api 六包仅版本号 diff,apps/web 客户端 src 零 diff;profile 合并块
无需同步。

### 历史:0.1.5-rc.1(上一记录版 0.1.5-alpha.2)

本插件触点全部兼容,**无代码改动**。上游这轮实质变化只有三处,均不触及
本插件:LLM 模型目录(`deepseek-v4-flash`→`deepseek-flash`;bundle 基线
cordis.patch.yml 改的是 agent-default-model 的 config 值,清单结构未动)、
web 客户端 UI 打磨(侧栏右栏/文档预览/代码块/统计 pill)、slot-catalog
一处 source 行号注释。逐面核对(对已安装 rc.1 安装体逐一验证):
packages/api 六包仅版本号 diff;插件/extension 接口触点(webServer
register/.port、settings.register get/watch/update、connection
authenticatedUrl、dsh.client 声明、client.js 下发路由、sidebar.footer.action
槽位)全部在位且形状一致;客户端协议 `__ModuleLoader__.load({id,factory})`
+ `require('react')` 种子不变。

复验:`node --check`(语法)+ `contract-smoke.mjs`(mock 宿主 18 项)+
`host-live-smoke.mjs`(真宿主 15 项;该工具即本轮新增的升级后第一道硬门)。

---

### 历史:0.1.3-alpha.2(上一记录版 0.1.2-rc.1)

本插件触点全部兼容,**无代码改动**。逐面结论:

- **宿主服务** —— `webServer.register({kind:'prefix',path,handler})`、
  `settings.register(ns, schema, {base})` 的 `get/watch/update`、
  `connection.authenticatedUrl()`:`packages/host/webserver`、`packages/settings/settings`
  在 rc.1→alpha.2 仅 `package.json` 版本号 diff,`browser-auth.ts` 零 diff;
- **客户端协议** —— `window.__ModuleLoader__.load({id,factory})` + `require('react')`
  种子 + `slots.inject/register` + `sidebar.footer.action` 槽位不变;
  `dsh.client` 声明形状(`platform`/`inject`)不变(上游只是把接口挪到
  `@deepseek-ai/dsh-package-manifest` 的 `DshClientManifest`)。boot 图仍收录
  `dsh-mobile` 条目,实机(0.1.3-alpha.2 GUI)侧栏入口 + dialog 正常;
- **`cordis.patch.yml` 行结构** —— `id/name/config/disabled/insert` 不变;
  web-app bundle 仍有 `directory-picker` 行,browse 后端/前端两包名未变。
  (上游新增行为:绝对路径的 `insert.name` 也会转 file URL;本插件用包名,不受影响。)

当时的复验门:`node --check`(语法)+ `contract-smoke.mjs`(mock 宿主 18 项)。

MIT License.
