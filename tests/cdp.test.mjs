import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { Cdp } from '../lib/cdp.js'

const a = { id: 'A', url: 'https://example.test/one', webSocketDebuggerUrl: 'ws://test/A' }
const b = { id: 'B', url: 'https://example.test/two', webSocketDebuggerUrl: 'ws://test/B' }

function setup(t, tabs) {
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  t.mock.method(Cdp.prototype, 'listTabs', async () => tabs)
  const open = t.mock.method(Cdp.prototype, '_open', async () => {})
  const send = t.mock.method(Cdp.prototype, 'send', async () => {})
  t.mock.method(Cdp.prototype, 'text', async function () { return this.target.id })
  return { tools, open, send, read: tools.cua_browser_read.execute }
}

test('read accepts a unique URL substring or a single unfiltered page', async (t) => {
  const tabs = [a, b]
  const { read } = setup(t, tabs)
  assert.deepEqual(await read({ tab: '/TWO' }), { ok: true, result: 'B' })
  tabs.pop()
  assert.deepEqual(await read({}), { ok: true, result: 'A' })
})

test('pages exposes targetId and read follows it across reorder, overriding tab', async (t) => {
  const tabs = [a, b]
  const { tools, read, open } = setup(t, tabs)
  const pages = await tools.cua_browser_pages.execute({})
  assert.match(pages.result, /targetId=A.*example\.test\/one/)
  assert.match(pages.result, /targetId=B.*example\.test\/two/)
  tabs.reverse()
  assert.deepEqual(await read({ targetId: 'A', tab: '/two' }), { ok: true, result: 'A' })
  assert.equal(open.mock.calls[0].arguments[0], a.webSocketDebuggerUrl)
})

for (const [code, args] of [
  ['AMBIGUOUS_TAB', { tab: 'example.test' }],
  ['AMBIGUOUS_TAB', {}],
  ['TAB_NOT_FOUND', { tab: '/missing' }],
  ['TARGET_CLOSED', { targetId: 'B', tab: '/one' }],
  ['TARGET_CLOSED', { targetId: 'a' }],
  ['TARGET_CLOSED', { targetId: '' }],
]) {
  test(`${code} before connection: ${JSON.stringify(args)}`, async (t) => {
    const { read, open, send } = setup(t, code === 'TARGET_CLOSED' ? [a] : [a, b])
    const out = await read(args)
    assert.equal(open.mock.callCount(), 0)
    assert.equal(send.mock.callCount(), 0)
    assert.equal(out.ok, false)
    assert.match(out.result, new RegExp(code + '.*cua_browser_pages'))
  })
}
