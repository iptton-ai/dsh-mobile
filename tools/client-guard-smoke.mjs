// 客户端入口冒烟:跑 lib/client.js 的真实 factory + apply(),核对两件事:
// ① 侧栏 foot「移动接入」入口的可见性矩阵 —— 哪些源该挂、哪些源不该挂;
// ② 目录流占位(dsh 0.2.3-alpha.3 起)—— 统一工厂 directory.browser 固定转发
//    browse 面 + 占四个 directoryFlow 槽位(0.4 起含编辑工作区对话框),以及自适应选择器在位时的让位。零网络、零 DOM、
// 零依赖,用于每次改守卫/升级 dsh 后的第一道客户端门(node --check 只查语法,
// 本脚本查行为)。
//
// client.js 是「已构建 bundle」形态:window.__ModuleLoader__.load({id, factory})
// 包裹,工厂内只 require 静态注册表模块(react)。这里用最小桩取出 factory,
// 再以不同 location 调 apply() —— apply() 只做 effect → slots.inject →
// slots.register / registerFactory,不需要真实渲染;组件只以桩 renderFactorySlot
// 探测转发目标。
//
// 用法:node tools/client-guard-smoke.mjs   (exit 0 = 全部通过)
const fs = await import('node:fs/promises')

const source = await fs.readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

let registration = null
const windowStub = { __ModuleLoader__: { load: (reg) => { registration = reg } } }
// 顶层只执行 window.__ModuleLoader__.load(...);factory 不在此刻运行。
new Function('window', source)(windowStub)

if (registration === null || typeof registration.factory !== 'function') {
  console.error('FAIL: bundle 未通过 window.__ModuleLoader__.load 注册 factory')
  process.exit(1)
}

// factory 里 react 只在组件内部用(R.useState / R.createElement),本脚本不渲染,
// 给个「任意属性都是函数」的桩即可,不引入运行时依赖。
const reactStub = new Proxy({}, { get: () => () => {} })
const mod = registration.factory((name) => {
  if (name === 'react') return reactStub
  throw new Error('unexpected require: ' + name)
})

const checks = []
const assert = (name, cond, extra = '') => {
  checks.push({ name, ok: !!cond })
  if (!cond) { console.error('FAIL:', name, extra); process.exitCode = 1 }
  else console.log('ok  :', name, extra)
}

/**
 * 以给定 location 跑一次 apply(),回收目录流占位与入口注册情况。
 * slots 桩按 dsh 0.3 的 ui-slots 形状给 registerFactory / entries / inject / register:
 *  - factoryTaken:统一工厂 directory.browser 已有定义(= 官方自适应目录选择器的
 *    浏览器半边在位),真实现会 throw「already has a definition」;
 *  - occupied:已被占用的目录流槽位(单槽位再注册会 throw)。
 */
function runApply(location, { factoryTaken = false, occupied = [] } = {}) {
  const registered = []
  const injected = []
  const factories = []
  const track = (d) => (typeof d === 'function' ? d : () => {})
  const ctx = {
    effect: (fn) => { const d = fn(); return () => { if (typeof d === 'function') d() } },
    slots: {
      registerFactory: (def, component) => {
        if (factoryTaken) throw new Error('slot factory "directory.browser" already has a definition')
        const record = { def, component }
        factories.push(record)
        return () => {}
      },
      entries: (name) => (occupied.includes(name) ? [{ name }] : []),
      inject: (name, fn) => { injected.push(name); return track(fn()) },
      register: (spec, component) => { registered.push({ ...spec, component }); return () => {} },
    },
  }
  Object.defineProperty(globalThis, 'location', { value: location, configurable: true, writable: true })
  const applyResult = mod.apply(ctx)
  return { registered, injected, factories, applyResult }
}

const DIRECTORY_HOLES = ['conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow', 'workspace.picker.directoryFlow', 'workspace.dialogs.directoryFlow']

// [标签, location, 是否应挂入口]
const matrix = [
  ['desktop 外壳 dsh-app://app', { protocol: 'dsh-app:', hostname: 'app' }, true],
  ['回环 IPv4 http://127.0.0.1:3080', { protocol: 'http:', hostname: '127.0.0.1' }, true],
  ['localhost', { protocol: 'http:', hostname: 'localhost' }, true],
  ['IPv6 回环 [::1]', { protocol: 'http:', hostname: '[::1]' }, true],
  ['IPv6 回环 ::1', { protocol: 'http:', hostname: '::1' }, true],
  ['局域网 http://192.168.1.5:3080', { protocol: 'http:', hostname: '192.168.1.5' }, false],
  ['公网 https://dsh.example.com', { protocol: 'https:', hostname: 'dsh.example.com' }, false],
  ['同名主机但非外壳协议 https://app', { protocol: 'https:', hostname: 'app' }, false],
  ['desktop 其它页面 dsh-app://shell', { protocol: 'dsh-app:', hostname: 'shell' }, false],
]

// 目录流占位组件:统一工厂把属主 props 原样转发给 browse 面;槽位占位组件再转发给统一工厂名。
const OWNER = { open: true, busy: false, onPicked: 'picked', onCancel: 'cancel', onError: 'error' }
const renderProbe = (calls) => (name, props, opts) => { calls.push({ name, props, opts }); return null }

for (const [label, location, expected] of matrix) {
  const { registered, injected, factories } = runApply(location)
  const entries = registered.filter((r) => r.name === 'sidebar.footer.action')
  const visible = entries.length === 1 && entries[0].id === 'dsh-mobile'
  assert(`${expected ? '挂  ' : '不挂'} ${label}`, visible === expected,
    visible ? JSON.stringify(entries[0]) : `registered=${registered.length}`)
  if (expected) assert(`      槽位为 sidebar.footer.action(${label})`, injected.includes('sidebar.footer.action'))

  // 目录流与页面源无关:任何页面都把三个槽位接到 browse(浏览对话框走正常鉴权 RPC)。
  assert(`      目录流:统一工厂 directory.browser(root)固定转发 directory.browser.web(${label})`,
    factories.length === 1 && factories[0].def.name === 'directory.browser' && factories[0].def.scope === 'root'
      && factories[0].def.inject().surface === 'directory.browser.web', JSON.stringify(factories.map((f) => f.def)))
  const calls = []
  factories[0]?.component({ renderFactorySlot: renderProbe(calls), ...OWNER })
  assert(`      目录流:工厂组件把属主 props 原样交给 browse 面(${label})`,
    calls.length === 1 && calls[0].name === 'directory.browser.web' && calls[0].props.open === true
      && calls[0].props.onPicked === 'picked' && calls[0].opts.fallback === null, JSON.stringify(calls))
  const holes = registered.filter((r) => DIRECTORY_HOLES.includes(r.name))
  assert(`      目录流:四个目录流槽位各占一位(${label})`,
    holes.length === 4 && [...new Set(holes.map((h) => h.name))].sort().join() === [...DIRECTORY_HOLES].sort().join()
      && injected.filter((n) => DIRECTORY_HOLES.includes(n)).length === 4,
    JSON.stringify({ holes: holes.map((h) => h.name), injected }))
  const outletCalls = []
  holes[0]?.component({ renderFactorySlot: renderProbe(outletCalls), ...OWNER })
  assert(`      目录流:槽位占位组件转发到统一工厂 directory.browser(${label})`,
    outletCalls.length === 1 && outletCalls[0].name === 'directory.browser' && outletCalls[0].opts.fallback === null)
}

// 宿主按 dsh.client.inject 决定加载顺序,槽位服务必须在位。
assert('exports.inject 声明 slots', Array.isArray(mod.inject) && mod.inject.includes('slots'))

// ── 让位矩阵 ──────────────────────────────────────────────────────────────
{
  // 官方自适应目录选择器在位(其浏览器半边已定义统一工厂并占位)→ 整体让位,
  // 不重复注册,也不影响侧栏入口。
  const { registered, injected, factories } = runApply({ protocol: 'http:', hostname: '127.0.0.1' }, { factoryTaken: true })
  assert('让位:统一工厂已有定义时不占目录流槽位', factories.length === 0
    && registered.filter((r) => DIRECTORY_HOLES.includes(r.name)).length === 0
    && injected.filter((n) => DIRECTORY_HOLES.includes(n)).length === 0, JSON.stringify({ injected }))
  assert('让位:侧栏「移动接入」入口照常挂', registered.filter((r) => r.name === 'sidebar.footer.action').length === 1)
}
{
  // 统一工厂注册成功但某个槽位已被别人占(单槽位重复注册会 throw)→ 该槽位跳过。
  const { registered } = runApply({ protocol: 'http:', hostname: '127.0.0.1' }, { occupied: ['sidebar.workspaces.directoryFlow'] })
  const holes = registered.filter((r) => DIRECTORY_HOLES.includes(r.name)).map((r) => r.name)
  assert('让位:已占用的槽位不重复注册,其余三槽位照占',
    holes.length === 3 && !holes.includes('sidebar.workspaces.directoryFlow'), JSON.stringify(holes))
}

const failed = checks.filter((c) => !c.ok).length
console.log(`\n${checks.length - failed}/${checks.length} 通过`)
