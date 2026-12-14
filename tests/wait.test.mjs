import { test } from 'node:test'
import assert from 'node:assert/strict'
import { waitForState } from '../lib/wait.js'
import { apply } from '../index.js'

test('unknown does not satisfy expected false; polls until a real match', async () => {
  const results = [undefined, false]
  await waitForState(async () => results.shift(), { expected: false })
  assert.equal(results.length, 0)
})

test('a stalled read is bounded and never started twice', async () => {
  let count = 0
  await assert.rejects(waitForState(() => {
    count++
    return new Promise(() => {})
  }, { timeoutMs: 20 }), /WAIT_TIMEOUT/)
  assert.equal(count, 1)
})

test('cancellation during a poll or delay stops the wait', async () => {
  for (const stalled of [false, true]) {
    const controller = new AbortController()
    let count = 0
    await assert.rejects(waitForState(async () => {
      count++
      setImmediate(() => controller.abort())
      return stalled ? new Promise(() => {}) : false
    }, {}, controller.signal), /abort/i)
    assert.equal(count, 1)
  }
})

test('wait tool rejects stale references and invalid timeouts without a display', async () => {
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  const wait = args => tools.cua_linux_wait.execute({ wid: 42, ...args })
  assert.match((await wait({ condition: 'checked', snapshot: 'gone', element: 2 })).result, /stale/)
  assert.match((await wait({ condition: 'visible', timeoutMs: 0 })).result, /timeout/)
  assert.equal((await wait({ condition: 'focused', element: 2 })).ok, false)
})
