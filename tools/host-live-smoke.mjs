// 真实宿主冒烟:用「已安装 dsh」的真包(@deepseek-ai/cordis + dsh-host-webserver)
// 起真实 cordis Context 与真实 HTTP 服务,跑 lib/index.js 的真实 apply(),再经
// node:http 逐项请求断言。与 contract-smoke(mock 宿主)互补:那边查「我们对宿主
// 形状的假设」,这边查「已安装 dsh 的真实形状」—— 真实 prefix 路由 + 真实路由
// 鉴权策略(dsh 0.2.2-rc.2 起默认 auth:'required',未声明即把无 cookie 请求挡在
// 503)+ 真实 .port getter + 真实 `webserver/entry-url` 事件派发(thisArg=WebServer
// 的监听隔离过滤)。
//
// settings 服务与 Token 插件本体各自拖一串持久化/Loader 依赖(configEditor /
// credentials / connection),不起真身:settings 给内存桩,Token 的监听用「挂在
// 另一个插件上下文上、inject 不含 webServer」的同形监听模拟(与上游 Token 插件
// 的注册位置同构,考的是 cordis 派发过滤)。settings 写面/可编辑性需要 Loader
// 条目,由 contract-smoke 覆盖。零 ~/.dsh 触碰、零外网。
//
// 用法(0.3 起宿主包要求 Node ≥24.22.3,用桌面 App 自带的 Node 跑):
//   ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
//     tools/host-live-smoke.mjs        (exit 0 = 全部通过)
//   已装 dsh 定位:DSH_GLOBAL_ROOT 环境变量,缺省 `npm root -g` 下的
//   @deepseek-ai/dsh/node_modules(npm 全局安装若残缺,解包桌面 App 后指过去:
//   `npx @electron/asar extract "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar" /tmp/dsh-asar`
//   再设 DSH_GLOBAL_ROOT=/tmp/dsh-asar/dsh/node_modules)。
import { execSync } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 定位已安装 dsh 的随包依赖(GUI 运行的就是这一份)─────────────────────
const globalRoot = process.env.DSH_GLOBAL_ROOT ?? (() => {
  try {
    return path.join(execSync('npm root -g', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(),
      '@deepseek-ai', 'dsh', 'node_modules')
  } catch {
    return null
  }
})()
if (!globalRoot || !fs.existsSync(path.join(globalRoot, '@deepseek-ai', 'cordis', 'lib', 'index.js'))) {
  console.error('无法定位可用的已装 dsh node_modules(需含 @deepseek-ai/cordis 与 dsh-host-webserver 的 lib/index.js;设 DSH_GLOBAL_ROOT 后重试)')
  process.exit(1)
}
const installed = (name) => pathToFileURL(path.join(globalRoot, ...name.split('/'), 'lib', 'index.js')).href
let dshVersion = '?'
try { dshVersion = JSON.parse(fs.readFileSync(path.join(globalRoot, '..', 'package.json'), 'utf8')).version } catch {}

const checks = []
const assert = (name, cond, extra = '') => {
  checks.push({ name, ok: !!cond })
  if (!cond) { console.error('FAIL:', name, extra); process.exitCode = 1 }
  else console.log('ok  :', name, extra)
}

// ── 起真实宿主:cordis Context + WebServer(port 0 = OS 分配,考 .port getter)──
const { Context } = await import(installed('@deepseek-ai/cordis'))
const { WebServer } = await import(installed('@deepseek-ai/dsh-host-webserver'))
const mod = await import(new URL('../lib/index.js', import.meta.url))

const ctx = new Context()
await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
// settings 内存桩(真实 dsh-settings 依赖 configEditor + Loader 条目)。
ctx.provide('settings', {
  async update(ns, patch) { throw new Error('no loader entry in live smoke: ' + ns + ' ' + JSON.stringify(patch)) },
})
// Token 监听桩:挂在另一个插件上下文上(inject 不含 webServer,与上游
// dsh-host-authentication-token 的注册位置同构),往 entries 追加签名 URL。
let tokenListenerHits = 0
await ctx.plugin({
  name: 'smoke-fake-token',
  inject: [],
  apply(c) {
    c.on('webserver/entry-url', (baseUrl, entries) => {
      tokenListenerHits += 1
      entries.push({ label: 'dsh web', url: baseUrl + '?token=live-token', open: true })
    })
  },
})

mod.apply(ctx, { gateway: '', label: 'live-host' }) // gateway 留空:走「未配置」降级路径,零外网
await sleep(150) // 等 ctx.inject(['settings']) 与路由注册落地

const ws = ctx.get('webServer')
const port = ws?.port
assert('webServer 服务在跑且 .port 为 OS 分配端口', Number.isInteger(port) && port > 0, 'port=' + String(port))

// ── 真实 HTTP 请求助手(全走 node:http,头部完全可控;默认不带任何 cookie)────
const call = (method, urlPath, headers = {}, body = null) =>
  new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, headers: {
          ...(body !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
          ...headers,
        } },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          let json = null
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
          resolve({ status: res.statusCode, json })
        })
      })
    req.on('error', () => resolve(null))
    req.end(body)
  })
const loopback = { host: '127.0.0.1:' + port }
const write = { 'x-dsh-mobile': '1' }

// ── 断言面(与 contract-smoke 同清单,但过的是真实宿主)──────────────────────
const host = await call('GET', '/pair/api/host', loopback)
assert('真实路由 /pair/api/host 200(无 cookie 请求可达 → auth:anonymous 生效)', host?.status === 200, JSON.stringify(host?.json))
assert('host 自述 relay 模式 + label', host?.json?.mode === 'relay' && host?.json?.label === 'live-host')

// 对照组:同一条真实 WebServer 上,不声明 auth 的路由对无 cookie 请求必须 503。
// 这条证明「默认 required」是真实破坏面(0.2.x 时代同一请求会 200),不是我们多虑。
const disposeControl = ws.register({
  kind: 'exact', path: '/smoke-required', handler(_req, res) { res.end('leak') },
})
const control = await call('GET', '/smoke-required', loopback)
assert('对照:未声明 auth 的路由对无 cookie 请求 503', control?.status === 503, 'status=' + String(control?.status))

const auth = await call('GET', '/pair/api/auth-url', loopback)
assert('auth-url 200:真实 cordis 派发 webserver/entry-url 收割到 Token 监听的签名 URL', auth?.status === 200
  && String(auth?.json?.url ?? '') === 'http://127.0.0.1:' + String(port) + '/?token=live-token', JSON.stringify(auth?.json))
assert('Token 监听确实被调用(thisArg=WebServer 的隔离过滤放行)', tokenListenerHits === 1, 'hits=' + String(tokenListenerHits))

const label0 = await call('GET', '/pair/api/label', loopback)
assert('label GET 200(settings 桩已注入;无 Loader 条目故只读)', label0?.status === 200 && label0?.json?.label === 'live-host',
  JSON.stringify(label0?.json))

const state = await call('GET', '/pair/api/state', loopback)
assert('state 200:中转状态在、未连接', state?.status === 200 && state?.json?.relay && state?.json?.relay?.connected === false)

const sec = await call('GET', '/pair/api/security-log', loopback)
assert('security-log 200 + 空事件表', sec?.status === 200 && Array.isArray(sec?.json?.events))
const ack = await call('POST', '/pair/api/security-log/ack', { ...loopback, ...write }, '{}')
assert('security-log/ack 200', ack?.status === 200)

// ── 管理面三重门(真实 HTTP 头路径)───────────────────────────────────────
const cross = await call('GET', '/pair/api/host', { ...loopback, origin: 'https://evil.example.com' })
assert('跨源 Origin 403', cross?.status === 403)
const noHeader = await call('POST', '/pair/api/stop', loopback, '{}')
assert('写操作缺 x-dsh-mobile 头 403', noHeader?.status === 403)
const nonLoop = await call('GET', '/pair/api/host', { host: '10.0.0.9:' + port })
assert('非 loopback Host 403', nonLoop?.status === 403, JSON.stringify(nonLoop))

// ── dispose:路由撤销 + 服务下线(端口关闭)────────────────────────────────
disposeControl()
await ctx.fiber.dispose()
const after = await call('GET', '/pair/api/host', loopback)
assert('dispose 后 HTTP 服务已下线(连接拒绝)', after === null)

console.log('\n' + (process.exitCode
  ? 'HOST LIVE SMOKE FAILED'
  : 'HOST LIVE SMOKE OK ✅ ' + checks.length + ' checks(真实宿主 dsh ' + dshVersion + ':' + globalRoot + ')'))
