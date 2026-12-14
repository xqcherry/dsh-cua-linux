import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Cdp } from '../lib/cdp.js'
import { apply } from '../index.js'
import { receiptOf } from '../lib/receipt.js'

for (const [label, response, settled, url, status] of [
  ['canonical URL', {}, true, 'https://example.test/', 'verified'],
  ['redirect within host', {}, true, 'https://example.test/login', 'dispatched'],
  ['host in query', {}, true, 'https://other.test/?next=example.test', 'dispatched'],
  ['timeout', {}, false, 'https://example.test/', 'dispatched'],
  ['protocol error', { errorText: 'net::ERR_FAILED' }, true, 'https://example.test/', 'failed'],
]) {
  test('goto: ' + label, async t => {
    const tools = {}
    apply({ tools: { register(tool) { tools[tool.name] = tool } } })
    const mock = (name, result) => t.mock.method(Cdp.prototype, name, async () => result)
    mock('attach')
    mock('delay')
    mock('waitFor', true)
    const send = mock('send', response)
    mock('settle', settled)
    mock('evaluate', { url, title: 'Test', ready: 'complete' })
    const out = await tools.cua_browser_goto.execute({ url: 'https://example.test' })
    assert.equal(send.mock.callCount(), 1)
    assert.equal(send.mock.calls[0].arguments[0], 'Page.navigate')
    assert.equal(receiptOf(out).status, status)
    assert.equal(out.ok, status === 'verified')
    if (response.errorText) assert.match(out.result, /ERR_FAILED/)
    else assert.ok(out.result.includes(url))
    if (!settled) assert.match(out.result, /timeout/i)
  })
}
