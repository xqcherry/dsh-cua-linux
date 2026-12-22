import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Cdp } from '../lib/cdp.js'

test('watchWait returns as soon as a DOM change is observed', async t => {
  const cdp = new Cdp(9222)
  let reads = 0
  const delays = []
  t.mock.method(Cdp.prototype, 'watchRead', async () => {
    reads++
    return reads === 1
      ? { mutations: 0, urlChanged: false }
      : { mutations: 2, urlChanged: false }
  })
  t.mock.method(Cdp.prototype, 'delay', async ms => { delays.push(ms) })
  const result = await cdp.watchWait({ timeoutMs: 1000, intervalMs: 10 })
  assert.equal(result.matched, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.state.mutations, 2)
  assert.equal(reads, 2)
  assert.deepEqual(delays, [10])
})

test('watchWait keeps the original budget when nothing changes', async t => {
  const cdp = new Cdp(9222)
  let clock = 1000
  let reads = 0
  const delays = []
  t.mock.method(Date, 'now', () => clock)
  t.mock.method(Cdp.prototype, 'watchRead', async () => {
    reads++
    return { mutations: 0, urlChanged: false }
  })
  t.mock.method(Cdp.prototype, 'delay', async ms => {
    delays.push(ms)
    clock += ms
  })
  const result = await cdp.watchWait({ timeoutMs: 350, intervalMs: 50 })
  assert.equal(result.matched, false)
  assert.equal(result.timedOut, true)
  assert.equal(result.state.mutations, 0)
  assert.equal(delays.reduce((sum, ms) => sum + ms, 0), 350)
  assert.equal(reads, delays.length + 1)
})

test('watchWait supports an explicit page condition and early exit', async t => {
  const cdp = new Cdp(9222)
  let reads = 0
  let evaluations = 0
  t.mock.method(Cdp.prototype, 'watchRead', async () => {
    reads++
    return { mutations: 0, urlChanged: false, url: 'https://example.test/' }
  })
  t.mock.method(Cdp.prototype, 'evaluate', async () => {
    evaluations++
    return evaluations === 2
  })
  t.mock.method(Cdp.prototype, 'delay', async () => {})
  const result = await cdp.watchWait({
    timeoutMs: 500, intervalMs: 20, condition: "!!document.querySelector('.done')",
  })
  assert.equal(result.matched, true)
  assert.equal(reads, 2)
  assert.equal(evaluations, 2)
})

test('watchWait tolerates a navigation context and exits on URL change', async t => {
  const cdp = new Cdp(9222)
  let reads = 0
  t.mock.method(Cdp.prototype, 'watchRead', async () => {
    reads++
    if (reads === 1) throw new Error('Execution context was destroyed.')
    return { mutations: 0, urlChanged: true, url: 'https://example.test/next' }
  })
  t.mock.method(Cdp.prototype, 'delay', async () => {})
  const result = await cdp.watchWait({ timeoutMs: 500 })
  assert.equal(result.matched, true)
  assert.equal(result.state.urlChanged, true)
})

test('watchWait is cancellable and never re-dispatches input', async t => {
  const controller = new AbortController()
  const cdp = new Cdp(9222, 10000, controller.signal)
  let reads = 0
  t.mock.method(Cdp.prototype, 'watchRead', async () => {
    reads++
    controller.abort(new Error('user cancelled'))
    return { mutations: 0, urlChanged: false }
  })
  t.mock.method(Cdp.prototype, 'delay', async () => {})
  await assert.rejects(cdp.watchWait({ timeoutMs: 1000 }), /user cancelled/)
  assert.equal(reads, 1)
})
