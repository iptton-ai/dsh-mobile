// 直连桥:局域网 / Tailscale / ZeroTier 零中转链路(2026-10-29)。
//
// 动机:手机与宿主同处可达网络(LAN / 虚拟局域网)时,业务流量不该绕道
// CF Worker 网关 —— 本桥在宿主侧监听一个用户配置的地址,把 App 的
// HTTP/WS 原样转发到 dsh 的 loopback 端口(进程内实时读取,dsh 重启漂移
// 免疫)。App 侧以「dshapp-direct 邀请」入簿,链路形态与 loopback 桌面
// 完全同构。
//
// 三条不变量:
//   1. 门禁:每个请求(HTTP 与 upgrade 一致)必须携带 `x-dshapp-direct`
//      头且等于桥钥匙 —— 钥匙即门禁,经二维码带外分发,与扫码配对同一
//      信任模型(持有邀请 = 持有钥匙)。缺头/错钥匙一律 403,不转发。
//   2. Host 头重写为 `127.0.0.1:<targetPort>` —— dsh-mobile 管理 API 的
//      loopback 门(isLoopbackAuthority)按 Host 头判定,App 直来的请求
//      Host 是桥地址,不重写则 auth-url 等管理面全 403。
//   3. 钥匙头转发前剥除(不向 dsh 泄漏;网关令牌语义在直连形态不存在)。
//
// 安全边界(文档明示):直连形态无中转 E2E(PSK 层只存在于网关中转)。
// Tailscale 链路由 WireGuard 加密;LAN 明文 HTTP 的防护就是本门禁钥匙
// (防同网陌生邻居),文档不承诺更多。
import http from 'node:http'
import net from 'node:net'

/** 直连邀请 scheme(App 端 parseDirectInvite 同词表)。 */
export const DIRECT_INVITE_SCHEME = 'dshapp-direct'

/** 桥钥匙形状:32B b64url(43 字符),与配对 PSK 同形。 */
export const DIRECT_KEY_RE = /^[A-Za-z0-9_-]{43}$/

/**
 * 组装直连邀请文本(App 扫码/粘贴入口;格式钉在本模块,面板与测试共用)。
 * @param {{base: string, key: string, label?: string}} p
 */
export function buildInvite({ base, key, label = '' }) {
  const u = encodeURIComponent(String(base ?? ''))
  const l = encodeURIComponent(String(label ?? ''))
  return `${DIRECT_INVITE_SCHEME}://connect?u=${u}&k=${key}${l ? `&l=${l}` : ''}`
}

/**
 * 创建直连桥服务。
 * @param {object} p
 * @param {() => object} p.getConfig 返回 {directBridge,directBridgePort,directBridgeHost,directBridgeKey}
 * @param {() => number|null} p.getTargetPort dsh loopback 端口(进程内实时读取)
 * @param {(msg: string) => void} p.log 运行日志(emit info)
 * @returns {{start(): Promise<boolean>, stop(): Promise<void>, state(): object}}
 *   start 返回是否实际监听(未启用/配置非法 = false,不抛)。
 */
export function createDirectBridge({ getConfig, getTargetPort, log }) {
  let server = null

  const portOf = (cfg) => {
    const n = Number(String(cfg.directBridgePort ?? '').trim())
    return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : 0
  }
  const enabled = () => String(getConfig().directBridge ?? '').trim() === 'on'
  const keyOk = () => DIRECT_KEY_RE.test(String(getConfig().directBridgeKey ?? ''))

  const gate = (req) => {
    const key = String(getConfig().directBridgeKey ?? '')
    return key.length > 0 && req.headers['x-dshapp-direct'] === key
  }

  /** Host 头改写 + 剥钥匙头(请求对象 → 转发用 headers)。 */
  const forwardHeaders = (req) => {
    const port = getTargetPort()
    const headers = { ...req.headers }
    headers.host = port ? `127.0.0.1:${port}` : headers.host
    delete headers['x-dshapp-direct']
    return headers
  }

  const reject403 = (res) => {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
    res.end('{"ok":false,"error":"direct bridge key required"}')
  }

  const handleRequest = (req, res) => {
    if (!gate(req)) return reject403(res)
    const port = getTargetPort()
    if (!port) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
      res.end('{"ok":false,"error":"dsh not ready"}')
      return
    }
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port,
        method: req.method,
        path: req.url,
        headers: forwardHeaders(req),
        agent: false,
      },
      (ures) => {
        res.writeHead(ures.statusCode ?? 502, ures.headers)
        ures.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end('{"ok":false,"error":"upstream unreachable"}')
    })
    req.on('error', () => upstream.destroy())
    req.pipe(upstream)
  }

  /** upgrade:原始 TCP 管道(重建请求头后直写,101 起双向透传)。 */
  const handleUpgrade = (req, socket, head) => {
    if (!gate(req)) {
      socket.destroy()
      return
    }
    const port = getTargetPort()
    if (!port) {
      socket.destroy()
      return
    }
    const headers = forwardHeaders(req)
    let out = `${req.method} ${req.url} HTTP/1.1\r\n`
    for (const [k, v] of Object.entries(headers)) {
      if (Array.isArray(v)) {
        for (const vv of v) out += `${k}: ${vv}\r\n`
      } else {
        out += `${k}: ${v}\r\n`
      }
    }
    out += '\r\n'
    const upstream = net.connect(port, '127.0.0.1', () => {
      upstream.write(out)
      if (head && head.length) upstream.write(head)
    })
    upstream.pipe(socket)
    socket.pipe(upstream)
    const kill = () => {
      upstream.destroy()
      socket.destroy()
    }
    upstream.on('error', kill)
    socket.on('error', kill)
    upstream.on('close', () => socket.destroy())
    socket.on('close', () => upstream.destroy())
  }

  const start = () =>
    new Promise((resolve) => {
      if (server) return resolve(false)
      const cfg = getConfig()
      if (!enabled()) return resolve(false)
      const port = portOf(cfg)
      if (!port) {
        log(`direct bridge: 端口非法(${String(cfg.directBridgePort ?? '')}),未监听;面板「直连桥」栏改 1024-65535`)
        return resolve(false)
      }
      if (!keyOk()) {
        log('direct bridge: 桥钥匙缺失/形状不对(需 32B b64url),未监听;面板重新启用可自动生成')
        return resolve(false)
      }
      const bind = String(cfg.directBridgeHost ?? '0.0.0.0').trim() || '0.0.0.0'
      const s = http.createServer(handleRequest)
      s.on('upgrade', handleUpgrade)
      s.once('error', (e) => {
        server = null
        log(`direct bridge: 监听失败 ${bind}:${port} — ${e && e.message ? e.message : e}`)
        resolve(false)
      })
      s.listen(port, bind, () => {
        server = s
        log(`direct bridge: listening on ${bind}:${port} → 127.0.0.1:${String(getTargetPort() ?? '?')}`)
        resolve(true)
      })
    })

  const stop = () =>
    new Promise((resolve) => {
      const s = server
      server = null
      if (!s) return resolve()
      try {
        s.closeAllConnections?.()
      } catch {}
      s.close(() => resolve())
    })

  const restart = async () => {
    await stop()
    return start()
  }

  const state = () => {
    const cfg = getConfig()
    return {
      running: !!server && server.listening,
      port: portOf(cfg),
      bind: String(cfg.directBridgeHost ?? '0.0.0.0').trim() || '0.0.0.0',
      keyReady: keyOk(),
    }
  }

  return { start, stop, restart, state }
}
