import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { Cdp } from '../lib/cdp.js'

async function setup(t) {
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  const frame = { id: 'main', loaderId: 'first' }
  const field = { backendDOMNodeId: 42, role: { value: 'textbox' }, name: { value: 'Search' },
    properties: [{ name: 'focused', value: { value: true } }], value: { value: 'private' } }
  const events = []
  const attach = t.mock.method(Cdp.prototype, 'attach', async function (_, id) {
    this.target = { id, url: 'https://example.test/' }
  })
  t.mock.method(Cdp.prototype, 'send', async method => {
    events.push(method)
    switch (method) {
      case 'Page.getFrameTree': return { frameTree: { frame } }
      case 'Accessibility.getFullAXTree': return { nodes: [
        { ...field, role: { value: 'StaticText' }, name: { value: 'private' }, properties: [{ name: 'editable', value: { value: true } }] },
        { ...field, frameId: 'child', name: { value: 'private' } },
        field,
      ] }
      case 'Accessibility.getPartialAXTree': return { nodes: [field] }
      default: throw Error('unexpected ' + method)
    }
  })
  const observe = () => tools.cua_browser_observe.execute({ targetId: 'A', port: 9345 })
  const result = await observe()
  assert.ok(result.ok)
  assert.doesNotMatch(result.result, /private|backendDOMNodeId/)
  const { controls } = JSON.parse(result.result)
  assert.equal(controls.length, 1)
  const [{ ref, ...control }] = controls
  assert.deepEqual(control, { role: 'textbox', name: 'Search', state: { focused: true } })
  const act = params => tools.cua_browser_click.execute({ ref, ...params })
  return { act, observe, frame, field, events, attach }
}

test('conflicting selectors, target, port, superseded and expired refs never attach', async t => {
  const { act, attach, observe } = await setup(t)
  for (const options of [{ selector: 'input' }, { targetId: 'B' }, { port: 9222 }]) {
    assert.equal((await act(options)).ok, false)
  }
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now + 120001)
  assert.match((await act()).result, /STALE_REF/)
  clock.mock.restore()
  assert.equal(attach.mock.callCount(), 1)
  await observe()
  assert.match((await act()).result, /STALE_REF/)
  assert.equal(attach.mock.callCount(), 2)
})

test('changed role, label or document refuses before input', async t => {
  const { act, frame, field, events } = await setup(t)
  field.role.value = 'button'
  assert.match((await act()).result, /STALE_REF/)
  field.role.value = 'textbox'
  field.name.value = 'New'
  assert.match((await act()).result, /STALE_REF/)
  frame.loaderId = 'second'
  assert.match((await act()).result, /STALE_REF/)
  assert.equal(events.some(method => method.startsWith('Input.') || method === 'DOM.resolveNode'), false)
})
