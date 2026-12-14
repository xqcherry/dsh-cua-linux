import { elementReceipt } from '../lib/atspi.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { Cdp } from '../lib/cdp.js'
import { guard, markDispatch, receiptOf, progressLabel, ok, dispatched, mismatch, verified, refused } from '../lib/receipt.js'

test('progress uses internal state, never text, without extending the wire schema', () => {
  const message = 'Action dispatched; Verify: ?'
  for (const [factory, label] of [
    [ok, '工具执行完成'], [verified, '效果已确认'], [dispatched, '已派发 · 效果待确认'],
    [refused, '未执行'], [mismatch, '已派发 · 验证失败'],
  ]) {
    const result = factory(message)
    assert.deepEqual(Reflect.ownKeys(result), ['ok', 'result'])
    assert.equal(progressLabel(result), label)
  }
})

test('concurrent failures preserve distinct dispatch state', async () => {
  const execute = guard(async ({ sent }) => {
    if (sent) markDispatch()
    await new Promise(resolve => setImmediate(resolve))
    throw new Error('connection closed')
  })
  const [a, b] = await Promise.all([true, false].map(sent => execute({ sent })))
  assert.deepEqual(receiptOf(a), { status: 'dispatched', dispatched: true, verified: null })
  assert.match(a.result, /Observe before retrying/)
  assert.deepEqual(receiptOf(b), { status: 'failed', dispatched: false, verified: null })
})

test('browser click followed by unrelated mutations is not verified', async t => {
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  for (const method of ['attach', 'watchBegin', 'click', 'delay']) {
    t.mock.method(Cdp.prototype, method, async () => {})
  }
  t.mock.method(Cdp.prototype, 'watchRead', async () => ({ mutations: 500 }))
  const out = await tools.cua_browser_click.execute({ selector: '#go' })
  assert.equal(receiptOf(out).status, 'dispatched')
  assert.doesNotMatch(out.result, /✓/)
  assert.match(out.result, /500/)
})

test('AT-SPI distinguishes matching, mismatching, unreadable and unacknowledged actions', async () => {
  const execute = guard(args => elementReceipt(args.response, args))
  for (const input of [{ text: 'private' }, { action: 'click', expectState: 'selected' }]) {
    for (const [value, status, pattern] of [
      [true, 'verified', /matches/], [false, 'failed', /mismatch/], [null, 'dispatched', /unavailable/],
    ]) {
      const out = await execute({ ...input, response: { dispatched: true, verified: value } })
      assert.equal(out.ok, value === true)
      assert.deepEqual(receiptOf(out), { status, verified: value, dispatched: true })
      assert.match(out.result, pattern)
      assert.doesNotMatch(out.result, /private/)
    }
    const unknown = await execute({ ...input, response: { dispatched: null } })
    assert.equal(receiptOf(unknown).dispatched, null)
    assert.match(unknown.result, /Observe before retrying/)
  }
})
