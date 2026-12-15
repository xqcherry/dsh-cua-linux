import assert from 'node:assert/strict'
import x11 from 'x11'
import { apply } from '../index.js'
import { call, connect, close } from '../lib/x11.js'

assert.ok(process.env.DISPLAY && process.env.CUA_PRIVATE_DISPLAY === process.env.DISPLAY)
const { X, root } = await connect()
const wid = X.AllocID()
const peer = await new Promise((resolve, reject) => x11.createClient((err, d) => err ? reject(err) : resolve(d.client)))
try {
  const other = await call(peer, 'require', 'xtest')
  await call(X, 'CreateWindow', wid, root, 10, 10, 220, 90, 0, 0, 0, 0, {
    overrideRedirect: 1, eventMask: 3,
  })
  await call(X, 'MapWindow', wid)
  await call(X, 'SetInputFocus', wid, 1)
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  const report = await tools.cua_linux_probe.execute({ cdpPorts: '1' })
  assert.ok(report.ok, report.result)
  console.log(report.result.split('### Verdict').at(-1))
  for (const label of ['X11', 'XTEST', 'Input arbitration']) {
    assert.ok(report.result.includes(label + ': available'))
  }
  const type = (text, signal) => tools.cua_linux_type.execute({ text, wid }, { signal })
  let pressed = 0, released = 0, interrupt = false, first
  X.on('event', e => {
    if (e.name === 'KeyPress') {
      first ??= performance.now()
      pressed++
      if (interrupt) other.FakeInput(6, 0, 0, root, 80, 50)
    }
    if (e.name === 'KeyRelease') released++
  })

  other.FakeInput(6, 0, 0, root, 65, 55)
  await call(peer, 'GetInputFocus')
  const start = performance.now()
  for (const text of ['ab', 'cd']) {
    const out = text === 'ab' ? await type(text)
      : await tools.cua_linux_input.execute({ wid, mode: 'insert', text })
    assert.ok(out.ok, out.result)
  }
  assert.equal(pressed, 4)
  assert.equal(released, 4)
  assert.ok(first - start >= 775)
  console.log('PASS: initial idle wait (ms)', Math.round(first - start), 'and consecutive input')
  const cancel = new AbortController()
  const onPress = e => {
    if (e.name === 'KeyPress') cancel.abort()
  }
  X.on('event', onPress)
  const cancelled = await type('abcd', cancel.signal)
  X.off('event', onPress)
  assert.equal(cancelled.ok, false)
  assert.match(cancelled.result, /CANCELLED; dispatched 1\/4/)
  assert.equal(pressed, 5)
  assert.equal(released, 5)
  console.log('PASS: cancellation after first key released it and stopped further input')
  interrupt = true
  const out = await type('abcd')
  assert.equal(out.ok, false, out.result)
  assert.match(out.result, /USER_BUSY; dispatched 1\/4/)
  assert.equal(pressed, 6)
  assert.equal(released, 6)
  console.log('PASS: independent XTEST motion stopped typing after 1/4 with key released')
} finally {
  peer.terminate()
  close()
}
