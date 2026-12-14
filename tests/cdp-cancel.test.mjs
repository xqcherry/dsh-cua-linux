import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Cdp } from '../lib/cdp.js'
import { apply } from '../index.js'

function socket(c, controller, events, cancelAt) {
  c.ws = {
    send(data) {
      const { method, params, id } = JSON.parse(data)
      const event = params.type || method
      events.push(event)
      queueMicrotask(() => {
        if (event === cancelAt) controller.abort()
        else c._onMessage({ data: JSON.stringify({ id, result: {} }) })
      })
    },
    close() {},
  }
}

for (const [down, up] of [['keyDown', 'keyUp'], ['mousePressed', 'mouseReleased']]) {
  test('cancel pending ' + down + ': release without any other input', async () => {
    const controller = new AbortController()
    const c = new Cdp(9222, 100, controller.signal)
    const events = []
    socket(c, controller, events, down)
    c.prepare = async () => ({ x: 5, y: 6 })
    await assert.rejects(down === 'keyDown' ? c.press('Enter') : c.click('button'), /abort/i)
    assert.deepEqual(events, [down, up])
    assert.equal(c.pending.size, 0)
  })
}

test('pre-cancelled press sends neither down nor up', async () => {
  const controller = new AbortController()
  const c = new Cdp(9222, 100, controller.signal)
  const events = []
  socket(c, controller, events)
  controller.abort()
  await assert.rejects(c.press('Enter'), /abort/i)
  assert.deepEqual(events, [])
})

test('registered read aborts a pending evaluation and closes the session', async t => {
  const controller = new AbortController()
  const events = []
  let client
  t.mock.method(Cdp.prototype, 'attach', async function () {
    client = this
    this.timeoutMs = 100
    socket(this, controller, events, 'Runtime.evaluate')
  })
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  const result = await tools.cua_browser_read.execute({}, { signal: controller.signal })
  assert.equal(result.ok, false)
  assert.match(result.result, /abort|cancel/i)
  assert.equal(client.pending.size, 0)
  assert.equal(client.ws, null)
})

test('settle interrupts a polling delay rather than treating abort as navigation', async () => {
  const controller = new AbortController()
  const c = new Cdp(9222, 100, controller.signal)
  c.evaluate = async () => {
    setImmediate(() => controller.abort())
    return { rs: 'loading' }
  }
  await assert.rejects(c.settle({ quietMs: 200, timeoutMs: 100 }), /abort/i)
})
