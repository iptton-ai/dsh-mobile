// 契约冒烟:mock 宿主 ctx 跑 lib/index.js 的真实 apply(),核对当前 dsh 的
// 服务形状 —— webServer.register(route)(须显式 auth:'anonymous')/
// `webserver/entry-url` 收割 launch-token URL(dsh 0.2.2-rc.2 Token Provider
// 迁移后 Connection.authenticatedUrl 已删)/ settings.update(entryId, patch)
// 写面 + config volatile 引用 + 'loader/volatile-update' 事件 / ctx.inject /
// ctx.effect —— 以及管理面的 loopback + 同源三重门。零网络、零副作用,用于
// 每次 dsh 版本升级后的第一道兼容门(node --check 只查语法,本脚本查契约)。
// 套件跑两轮(同一宿主形状,差别只在 Token 监听是否贡献签名 URL):
//  A. token:监听在位 → /api/auth-url 200 交付含 token 的根 URL;
//  B. no-token:无人贡献 → 503 明确报因(不崩、不谎报)。
//
// 用法:node tools/contract-smoke.mjs   (exit 0 = 全部通过)
const mod = await import(new URL('../lib/index.js', import.meta.url))

const checks = []
const assert = (name, cond, extra = '') => {
  checks.push({ name, ok: !!cond })
  if (!cond) { console.error('FAIL:', name, extra); process.exitCode = 1 }
  else console.log('ok  :', name, extra)
}

async function runScenario(tag, buildHost) {
  const disposers = []
  let route = null
  const host = buildHost({
    disposers,
    registerRoute: (r) => { route = r; return () => { route = null } },
  })

  mod.apply(host.ctx, host.config)

  const call = async (method, url, headers = { host: '127.0.0.1:45999' }, body = null) => {
    const res = { status: 0, headers: null, text: '', writeHead(s, h) { this.status = s; this.headers = h }, end(b) { this.text = String(b ?? '') } }
    const req = {
      method, url, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      on: (ev, fn) => { if (ev === 'data' && body) fn(Buffer.from(JSON.stringify(body))); if (ev === 'end') fn() },
    }
    await route.handler(req, res)
    let json = null; try { json = JSON.parse(res.text) } catch {}
    return { status: res.status, json }
  }

  assert(`[${tag}] webServer.register 注册了 prefix 路由`, route !== null && route.kind === 'prefix' && route.path === '/pair')
  // dsh 0.2.2-rc.2 起路由默认 auth:'required':不显式 anonymous,App 首次取
  // auth-url(此时还没 cookie)就会被宿主挡在 401/503。
  assert(`[${tag}] 路由显式 auth:'anonymous'`, route?.auth === 'anonymous', 'auth=' + String(route?.auth))

  const h = await call('GET', '/pair/api/host')
  assert(`[${tag}] /api/host 200 + relay 模式`, h.status === 200 && h.json.mode === 'relay', JSON.stringify(h.json))
  assert(`[${tag}] /api/host 回机器名与宿主键`, h.json.label === 'smoke-host' && typeof h.json.host === 'string')
  const auth = await call('GET', '/pair/api/auth-url')
  if (host.tokenUrl === null) {
    assert(`[${tag}] /api/auth-url 无人贡献 token → 503 报因`, auth.status === 503 && auth.json.ok === false
      && /launch token unavailable/.test(String(auth.json.error)), JSON.stringify(auth.json))
  } else {
    assert(`[${tag}] /api/auth-url 200 + 交付 launch token URL`, auth.status === 200 && auth.json.url.endsWith('token=smoke-token'), JSON.stringify(auth.json))
  }
  const labelGet = await call('GET', '/pair/api/label')
  assert(`[${tag}] /api/label GET 可编辑`, labelGet.status === 200 && labelGet.json.editable === true && labelGet.json.label === 'smoke-host', JSON.stringify(labelGet.json))
  const labelPost = await call('POST', '/pair/api/label', { host: '127.0.0.1:45999', 'x-dsh-mobile': '1' }, { label: 'renamed' })
  assert(`[${tag}] /api/label POST 经 settings 写面落盘`, labelPost.status === 200 && labelPost.json.label === 'renamed', JSON.stringify(labelPost.json))
  assert(`[${tag}] 宿主侧 settings 值已更新`, host.readPersisted().label === 'renamed')
  const keyGet = await call('GET', '/pair/api/admin-key')
  assert(`[${tag}] /api/admin-key GET 掩码语义`, keyGet.status === 200 && keyGet.json.configured === false && keyGet.json.editable === true)
  const keyShort = await call('POST', '/pair/api/admin-key', { host: '127.0.0.1:45999', 'x-dsh-mobile': '1' }, { adminKey: 'short' })
  assert(`[${tag}] /api/admin-key POST 拒 <16 字符`, keyShort.status === 400, JSON.stringify(keyShort.json))
  const keyPost = await call('POST', '/pair/api/admin-key', { host: '127.0.0.1:45999', 'x-dsh-mobile': '1' }, { adminKey: '0123456789abcdef' })
  assert(`[${tag}] /api/admin-key POST 落盘 + 掩码`, keyPost.status === 200 && keyPost.json.configured === true
    && host.readPersisted().adminKey === '0123456789abcdef', JSON.stringify(keyPost.json))

  const state = await call('GET', '/pair/api/state')
  assert(`[${tag}] /api/state 200 + relay/信号状态`, state.status === 200 && state.json.mode === 'relay'
    && state.json.relay && state.json.relay.connected === false
    && state.json.signal && state.json.signal.connected === false)
  const sec = await call('GET', '/pair/api/security-log')
  assert(`[${tag}] /api/security-log 200 + events 数组`, sec.status === 200 && Array.isArray(sec.json.events) && sec.json.unack === 0)
  const ack = await call('POST', '/pair/api/security-log/ack', { host: '127.0.0.1:45999', 'x-dsh-mobile': '1' })
  assert(`[${tag}] /api/security-log/ack 200`, ack.status === 200 && ack.json.ok === true)

  const nonLoop = await call('GET', '/pair/api/host', { host: '10.0.0.9:45999' })
  assert(`[${tag}] 非 loopback Host 403(管理面三重门)`, nonLoop.status === 403)
  const cross = await call('GET', '/pair/api/host', { host: '127.0.0.1:45999', origin: 'https://evil.example.com' })
  assert(`[${tag}] 跨源 Origin 403`, cross.status === 403)
  const noHeader = await call('POST', '/pair/api/stop', { host: '127.0.0.1:45999' })
  assert(`[${tag}] 写操作缺 x-dsh-mobile 头 403`, noHeader.status === 403)

  for (const d of disposers) { try { d() } catch (e) { assert(`[${tag}] disposer 无异常`, false, String(e)) } }
  assert(`[${tag}] dispose 后路由撤销`, route === null)
}

// ── 宿主形状(dsh 0.3.0:volatile 投影 + settings.update 写面 + entry-url)────
// 模拟 cordis volatile 投影:config 字段为稳定引用,.get() 读当前值;
// settings.update(entryId, patch) 改底层数据后广播 volatile-update 事件。
// tokenUrl=null 时不挂 webApp、entry-url 无人监听(Token 插件未装的宿主)。
function buildHost({ disposers, registerRoute, tokenUrl }) {
  const store = { label: 'smoke-host', adminKey: '' }
  const volatileRef = (key) => ({ get: () => store[key] })
  const listeners = new Set()
  const settingsService = {
    async update(entryId, patch) {
      assert('[volatile] settings.update 用 entryId=dsh-mobile', entryId === 'dsh-mobile', 'entryId=' + String(entryId))
      Object.assign(store, patch)
      for (const fn of listeners) fn()
    },
  }
  const fakeWs = {
    port: 45999, protocol: 'http:',
    getOrigin: () => 'http://127.0.0.1:45999/',
    register: registerRoute,
  }
  const ctx = {
    logger: { info() {}, warning() {}, error() {} },
    get: (n) => (n === 'webServer'
      ? fakeWs
      : n === 'webApp' && tokenUrl !== null
        ? { getAdvertisedUrl: () => 'http://127.0.0.1:45999/' }
        : undefined),
    emit: (thisArg, ev, base, entries) => {
      if (tokenUrl === null) return
      assert('[token] entry-url 以 WebServer 为 thisArg、以 webApp 公布的根 URL 发射',
        thisArg === fakeWs && ev === 'webserver/entry-url' && base === 'http://127.0.0.1:45999/',
        JSON.stringify([ev, base]))
      // 干扰项:异源条目、无 token 条目、双 token 条目都不得被采用(筛选条件
      // 镜像上游 dsh-client-remote-connection.tokenLoginUrl)。
      entries.push({ label: 'decoy-origin', url: 'http://other.example/?token=nope', open: false })
      entries.push({ label: 'decoy-none', url: 'http://127.0.0.1:45999/', open: false })
      entries.push({ label: 'decoy-double', url: 'http://127.0.0.1:45999/?token=a&token=b', open: false })
      entries.push({ label: 'dsh web', url: tokenUrl, open: true })
    },
    inject: (deps, fn) => {
      if (!deps.includes('settings')) return
      fn({
        // fiber.entry.options.id 提供 entryId。
        fiber: { entry: { options: { id: 'dsh-mobile' } } },
        on: (ev, cb) => {
          if (ev !== 'loader/volatile-update') return () => {}
          listeners.add(cb)
          return () => { listeners.delete(cb) }
        },
        effect: (f) => { const d = f(); if (typeof d === 'function') disposers.push(d) },
        settings: settingsService,
      })
    },
    effect: (f) => { const d = f(); if (typeof d === 'function') disposers.push(d) },
  }
  return {
    ctx,
    tokenUrl,
    config: {
      gateway: '',
      label: volatileRef('label'),
      adminKey: volatileRef('adminKey'),
    },
    readPersisted: () => ({ label: store.label, adminKey: store.adminKey }),
  }
}

await runScenario('token', (o) => buildHost({ ...o, tokenUrl: 'http://127.0.0.1:45999/?token=smoke-token' }))
await runScenario('no-token', (o) => buildHost({ ...o, tokenUrl: null }))

console.log('\n' + (process.exitCode ? 'CONTRACT SMOKE FAILED' : 'CONTRACT SMOKE OK ✅ ' + checks.length + ' checks'))
