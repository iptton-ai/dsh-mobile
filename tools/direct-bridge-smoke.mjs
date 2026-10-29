// 直连桥冒烟:真实 TCP 栈(lib/direct-bridge.js)+ 假上游 dsh(回显所收
// Host/钥匙头)。核对三条不变量:钥匙门(缺/错 403)、Host 重写(loopback
// 门放行)、钥匙头剥除(不向 dsh 泄漏);另核 upgrade 原始管道与 101 透传。
// 用法:node tools/direct-bridge-smoke.mjs   (exit 0 = 全部通过)
import http from 'node:http'
import net from 'node:net'
import { buildInvite, createDirectBridge, DIRECT_KEY_RE } from '../lib/direct-bridge.js'

const KEY = 'aA1-bB2_cC3-dD4_eE5-fF6_gG7-hH8_iI9-jJ0-kK1' // 43B b64url

const checks = []
const assert = (name, cond, extra = '') => {
  checks.push({ name, ok: !!cond })
  if (!cond) { console.error('FAIL:', name, extra); process.exitCode = 1 }
  else console.log('ok  :', name, extra)
}

/** 假上游 dsh:HTTP 回显收到的 host/钥匙头;upgrade 回 101 + 一条数据。 */
async function startUpstream() {
  const seen = {}
  const server = http.createServer((req, res) => {
    seen.host = req.headers.host
    seen.direct = req.headers['x-dshapp-direct'] ?? null
    seen.url = req.url
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ host: req.headers.host }))
  })
  server.on('upgrade', (req, socket) => {
    seen.upgradeHost = req.headers.host
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: fakenocheck\r\n\r\n')
    socket.write('hello-from-upstream')
    socket.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, seen }
}

function bridgeFetch(port, { key, path = '/pair/api/auth-url' }) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path, headers: key === undefined ? {} : { 'x-dshapp-direct': key } },
      (res) => {
        let body = ''
        res.on('data', (c) => { body += c })
        res.on('end', () => resolve({ status: res.statusCode, body }))
      },
    )
    req.on('error', reject)
  })
}

/** 原始 socket 发 upgrade(带钥匙),回 101 即透传成立。 */
function upgradeProbe(port, { key }) {
  return new Promise((resolve, reject) => {
    const head = [
      'GET /api/remote.mux HTTP/1.1',
      'Host: 127.0.0.1:' + port,
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version: 13',
      ...(key === undefined ? [] : ['x-dshapp-direct: ' + key]),
      '\r\n',
    ].join('\r\n')
    const socket = net.connect(port, '127.0.0.1', () => socket.write(head))
    let buf = ''
    socket.on('data', (c) => {
      buf += c.toString('latin1')
      if (buf.includes('\r\n\r\n')) {
        socket.destroy()
        resolve(buf)
      }
    })
    socket.on('error', reject)
    setTimeout(() => { socket.destroy(); reject(new Error('upgrade timeout')) }, 3000).unref()
  })
}

const upstream = await startUpstream()
let cfg = {
  directBridge: 'on',
  directBridgePort: '47816',
  directBridgeHost: '127.0.0.1',
  directBridgeKey: KEY,
}
const bridge = createDirectBridge({
  getConfig: () => cfg,
  getTargetPort: () => upstream.port,
  log: (m) => console.log('  [bridge]', m),
})

// 1) 邀请与钥匙形状
assert('DIRECT_KEY_RE accepts 43B b64url', DIRECT_KEY_RE.test(KEY))
assert('DIRECT_KEY_RE rejects short keys', !DIRECT_KEY_RE.test('tooshort'))
const inv = buildInvite({ base: 'http://100.64.0.5:47816', key: KEY, label: 'mac mini' })
assert(
  'invite format',
  inv === 'dshapp-direct://connect?u=http%3A%2F%2F100.64.0.5%3A47816&k=' + KEY + '&l=mac%20mini',
  inv,
)

// 2) 非法端口 → start=false 不抛
cfg = { ...cfg, directBridgePort: '80' }
assert('start() with invalid port resolves false', (await bridge.start()) === false)
cfg = { ...cfg, directBridgePort: '47816' }
assert('start() listens', (await bridge.start()) === true)
assert('state() reports running', bridge.state().running === true)

// 3) 钥匙门
const noKey = await bridgeFetch(47816, { key: undefined })
assert('missing key → 403', noKey.status === 403, 'got ' + noKey.status)
const badKey = await bridgeFetch(47816, { key: 'x'.repeat(43) })
assert('wrong key → 403', badKey.status === 403, 'got ' + badKey.status)

// 4) 正确钥匙:转发 + Host 重写 + 钥匙剥除
const ok = await bridgeFetch(47816, { key: KEY })
assert('valid key → 200', ok.status === 200, 'got ' + ok.status)
assert('upstream saw rewritten loopback Host', upstream.seen.host === '127.0.0.1:' + String(upstream.port), String(upstream.seen.host))
assert('bridge key stripped before upstream', upstream.seen.direct === null)

// 5) upgrade 透传:101 + 上游数据回流 + Host 重写
const up = await upgradeProbe(47816, { key: KEY })
assert('upgrade passes 101 through', up.startsWith('HTTP/1.1 101'), up.slice(0, 40))
assert('upgrade body flows back', up.includes('hello-from-upstream'))
assert('upgrade Host rewritten', upstream.seen.upgradeHost === '127.0.0.1:' + String(upstream.port), String(upstream.seen.upgradeHost))
const upNoKey = await upgradeProbe(47816, { key: undefined }).catch((e) => String(e))
assert('upgrade without key → no 101', !String(upNoKey).startsWith('HTTP/1.1 101'))

// 6) 停用:stop 后监听关闭
await bridge.stop()
assert('stop() closes listener', bridge.state().running === false)
const closed = await bridgeFetch(47816, { key: KEY }).catch((e) => String(e))
assert('port closed after stop', String(closed).includes('ECONNREFUSED'))

// 7) 禁用态 start() 不监听
cfg = { ...cfg, directBridge: '' }
assert('disabled config → start() false', (await bridge.start()) === false)

upstream.server.close()
const failed = checks.filter((c) => !c.ok).length
console.log(`\n${checks.length - failed}/${checks.length} checks passed`)
if (failed) process.exit(1)
