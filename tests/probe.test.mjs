import { test } from 'node:test'
import assert from 'node:assert/strict'
import { probe } from '../lib/probe.js'
import { apply, name } from '../index.js'

// Unit tests never inspect the user's X server or accessibility bus.
delete process.env.DISPLAY
delete process.env.DBUS_SESSION_BUS_ADDRESS

test('probe 返回结构化报告且结论非空', async () => {
  const r = await probe({ cdpPorts: [9222] })
  assert.ok(typeof r.text === 'string' && r.text.length > 100)
  assert.ok(Array.isArray(r.data.verdict) && r.data.verdict.length > 0)
  assert.ok(r.text.includes('XTEST'))
})

test('插件能把工具注册进 ctx.tools（离屏、不依赖宿主）', async () => {
  const registered = []
  const fakeCtx = { tools: { register: (t) => registered.push(t) } }
  apply(fakeCtx)
  const tool = registered.find((t) => t.name === 'cua_linux_probe')
  assert.ok(tool, '应当注册 cua_linux_probe')
  assert.ok(tool.description.length > 20)
  const out = await tool.execute({ cdpPorts: '9222' })
  assert.equal(out.ok, true)
  assert.ok(out.result.includes('Linux computer-use capability probe'))
})

test('插件名与包名一致（loader 按 name 解析）', () => {
  assert.equal(name, 'dsh-cua-linux')
})

test('X11 session without DISPLAY still reports six independent capabilities', async t => {
  const original = { ...process.env }
  t.after(() => { process.env = original })
  delete process.env.DISPLAY
  process.env.XDG_SESSION_TYPE = 'x11'
  const report = await probe({ cdpPorts: [9222] })
  const { capabilities } = report.data
  assert.deepEqual(Object.keys(capabilities).sort(), ['arbiter', 'atspi', 'cdp', 'progress', 'x11', 'xtest'])
  for (const key of ['x11', 'xtest', 'progress', 'arbiter']) assert.equal(capabilities[key], 'unavailable')
})

test('CDP probe rejects ordinary HTTP and accepts DevTools version metadata', async t => {
  const { createServer } = await import('node:http')
  const { hasDebugPort } = await import('../lib/cdp.js')
  let payload = { message: 'OK' }
  const server = createServer((req, res) => {
    if (req.url !== '/json/version') res.writeHead(404)
    res.end(JSON.stringify(payload))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()
  assert.equal(await hasDebugPort(port), false)
  const check = async () => (await probe({ cdpPorts: [port] })).data.capabilities.cdp
  assert.equal(await check(), 'unavailable')
  payload = { Browser: 'Chrome/156', 'Protocol-Version': '1.3',
    webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/test' }
  assert.equal(await hasDebugPort(port), true)
  assert.equal(await check(), 'available')
})

test('no protocol reply is unknown, cancellation propagates', async t => {
  const { createServer } = await import('node:http')
  const { debugPortStatus } = await import('../lib/cdp.js')
  const server = createServer(() => {})
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address()
  assert.equal(await debugPortStatus(port, 50), 'unknown')
  await assert.rejects(debugPortStatus(port, 800, AbortSignal.abort()), /abort/i)
})
