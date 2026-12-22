import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { receiptOf } from '../lib/receipt.js'

function setup(options = {}) {
  const state = {
    window: { wid: 55, pid: 77, title: 'Settings', generation: 1 },
    controls: [
      {
        path: '/auto', pid: 77, name: 'Auto save', role: 'check box', text: 'off',
        enabled: true, showing: true, checked: false, selected: false, focused: false,
        editable: false, actions: ['click'],
      },
      {
        path: '/sync', pid: 77, name: 'Sync', role: 'check box', text: 'idle',
        enabled: true, showing: true, checked: false, selected: false, focused: false,
        editable: false, actions: ['click'],
      },
    ],
    calls: [],
    observes: 0,
    writes: 0,
    onAction: options.onAction || null,
    observeError: null,
    actionReply: null,
  }

  function observeNodes(req) {
    const name = String(req.name || '').toLowerCase()
    const role = String(req.role || '').toLowerCase()
    const limit = Math.max(1, Math.min(500, req.limit ?? 120))
    const nodes = []
    let scanned = 0
    for (const control of state.controls.slice(0, limit)) {
      scanned++
      if (name && !control.name.toLowerCase().includes(name)) continue
      if (role && role !== control.role.toLowerCase()) continue
      if (req.interactive && !(control.editable || control.actions.length)) continue
      const node = {
        path: control.path,
        pid: control.pid,
        depth: 1,
        parentId: null,
        name: control.name,
        role: control.role,
        enabled: control.enabled,
        showing: control.showing,
        checked: control.checked,
        selected: control.selected,
        focused: control.focused,
        editable: control.editable,
        actions: [...control.actions],
        bounds: { x: 10, y: 10, width: 100, height: 24 },
      }
      if (req.textLimit) node.text = control.text.slice(0, req.textLimit)
      nodes.push(node)
    }
    return { nodes, scanned, truncated: state.controls.length > limit }
  }

  async function request(req, signal) {
    state.calls.push(req)
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    if (req.operation === 'observe') {
      state.observes++
      if (state.observeError) throw state.observeError
      return observeNodes(req)
    }
    const current = state.controls.find(c => c.path === req.node?.path && c.pid === req.node?.pid)
    if (!current) throw new Error('The element is no longer available. Observe the window again.')
    for (const key of ['name', 'role', 'actions']) {
      if (JSON.stringify(current[key]) !== JSON.stringify(req.node[key])) {
        throw new Error('The element changed. Observe the window again.')
      }
    }
    if (req.operation === 'state') {
      return Object.fromEntries(
        ['enabled', 'showing', 'checked', 'selected', 'focused', 'editable'].map(k => [k, current[k]]),
      )
    }
    if (state.actionReply) return state.actionReply(req, state)
    state.writes++
    state.onAction?.(state)
    if (req.operation === 'action') {
      if (req.action === 'click') current.checked = !current.checked
      if (req.expectState === undefined) return { dispatched: true }
      return { dispatched: true, verified: current[req.expectState] === true }
    }
    if (req.operation === 'set_text' || req.operation === 'insert_text') {
      current.text = req.text
      return { dispatched: true, verified: current.text === req.text }
    }
    throw new Error('Unsupported test operation.')
  }

  async function accessibleWindow() {
    return { ...state.window }
  }

  const tools = {}
  apply(
    { tools: { register(tool) { tools[tool.name] = tool } } },
    { accessibleWindow, requestAtspi: request },
  )
  const observe = async (extra = {}) => {
    const out = await tools.cua_linux_observe.execute({ wid: 55, ...extra }, {})
    return { out, value: JSON.parse(out.result) }
  }
  const element = (args, exec = {}) =>
    tools.cua_linux_element.execute({ wid: 55, ...args }, exec)
  return { state, tools, observe, element }
}

test('observeAfter defaults off and preserves the existing element receipt', async () => {
  const { state, observe, element } = setup()
  const { value: first } = await observe()
  const out = await element({ snapshot: first.snapshot, element: 1, action: 'click', expectState: 'checked' })
  assert.equal(out.ok, true)
  assert.equal(out.result, 'Control state read-back matches.')
  assert.equal(receiptOf(out).status, 'verified')
  assert.equal(state.observes, 1)
  assert.equal(state.writes, 1)

  const stale = await element({ snapshot: first.snapshot, element: 2, action: 'click' })
  assert.equal(stale.ok, false)
  assert.match(stale.result, /stale element/)
  assert.equal(state.writes, 1)

  const explicit = await observe()
  const off = await element({
    snapshot: explicit.value.snapshot, element: 1, action: 'click', observeAfter: false,
  })
  assert.equal(off.ok, true)
  assert.match(off.result, /^Action sent\./)
  assert.throws(() => JSON.parse(off.result))
  assert.equal(state.observes, 2)
  assert.equal(state.writes, 2)
})

test('observeAfter returns a fresh snapshot that replaces the old one', async () => {
  const { state, observe, element } = setup()
  const { value: first } = await observe({ textLimit: 4 })
  assert.equal(first.controls[0].text, 'off')

  const out = await element({
    snapshot: first.snapshot, element: 1, action: 'click', expectState: 'checked', observeAfter: true,
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.actionStatus, 'dispatched')
  assert.equal(parsed.verified, true)
  assert.equal(parsed.observationStatus, 'fresh')
  assert.notEqual(parsed.snapshot, first.snapshot)
  assert.equal(parsed.truncated, false)
  assert.equal(parsed.controls.length, 2)
  assert.equal(parsed.controls[0].checked, true)
  assert.equal(parsed.controls[1].checked, false)
  assert.equal('text' in parsed.controls[0], false)
  assert.equal(receiptOf(out).status, 'verified')
  assert.equal(receiptOf(out).dispatched, true)
  assert.equal(state.writes, 1)
  assert.equal(state.observes, 2)

  const stale = await element({ snapshot: first.snapshot, element: 2, action: 'click' })
  assert.equal(stale.ok, false)
  assert.match(stale.result, /stale element/)
  assert.equal(state.writes, 1)

  const second = await element({
    snapshot: parsed.snapshot, element: 2, action: 'click', expectState: 'checked', observeAfter: true,
  })
  assert.equal(second.ok, true)
  const parsedSecond = JSON.parse(second.result)
  assert.equal(parsedSecond.observationStatus, 'fresh')
  assert.deepEqual(parsedSecond.controls.map(control => control.checked), [true, true])
  assert.equal(state.writes, 2)
  assert.equal(state.observes, 3)
})

test('observeAfter keeps original filters, omits text and echoes no input', async () => {
  const { state, observe, element } = setup()
  const { value: first } = await observe({ name: 'auto', role: 'check box', interactive: true, textLimit: 8 })
  assert.equal(first.controls.length, 1)

  const secret = '设置🙂'
  const out = await element({
    snapshot: first.snapshot, element: 1, text: secret, observeAfter: true,
  })
  assert.equal(out.ok, true)
  assert.equal(out.result.includes(secret), false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.verified, true)
  assert.equal(parsed.controls.length, 1)
  assert.equal('text' in parsed.controls[0], false)
  const refresh = state.calls.at(-1)
  assert.equal(refresh.operation, 'observe')
  assert.equal(refresh.name, 'auto')
  assert.equal(refresh.role, 'check box')
  assert.equal(refresh.interactive, true)
  assert.equal(refresh.textLimit, 0)
})

test('observation failure keeps dispatch evidence, invalidates the snapshot and never retries', async () => {
  const { state, observe, element } = setup()
  const { value: first } = await observe()
  state.observeError = new Error('AT-SPI request failed or timed out.')

  const out = await element({
    snapshot: first.snapshot, element: 1, action: 'click', expectState: 'checked', observeAfter: true,
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.actionStatus, 'dispatched')
  assert.equal(parsed.verified, true)
  assert.equal(parsed.observationStatus, 'failed')
  assert.equal(parsed.snapshot, null)
  assert.deepEqual(parsed.controls, [])
  assert.match(parsed.error, /AT-SPI request failed/)
  assert.equal(state.writes, 1)
  assert.equal(state.observes, 2)
  const detail = receiptOf(out)
  assert.equal(detail.status, 'dispatched')
  assert.equal(detail.dispatched, true)

  const stale = await element({ snapshot: first.snapshot, element: 1, action: 'click' })
  assert.equal(stale.ok, false)
  assert.match(stale.result, /stale element/)
  assert.equal(state.writes, 1)
})

test('a changed window identity stops before re-observation', async () => {
  const { state, observe, element } = setup({
    onAction: (s) => { s.window.generation++ },
  })
  const { value: first } = await observe()
  const out = await element({
    snapshot: first.snapshot, element: 1, action: 'click', observeAfter: true,
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.actionStatus, 'dispatched')
  assert.equal(parsed.observationStatus, 'changed')
  assert.equal(parsed.snapshot, null)
  assert.match(parsed.error, /window changed/)
  assert.equal(state.writes, 1)
  assert.equal(state.observes, 1)
  assert.equal(receiptOf(out).dispatched, true)
})

test('cancellation after dispatch returns its receipt without observing or retrying', async () => {
  const controller = new AbortController()
  const { state, observe, element } = setup({
    onAction: () => controller.abort(),
  })
  const { value: first } = await observe()
  const out = await element({
    snapshot: first.snapshot, element: 1, action: 'click', expectState: 'checked', observeAfter: true,
  }, { signal: controller.signal })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.actionStatus, 'dispatched')
  assert.equal(parsed.verified, true)
  assert.equal(parsed.observationStatus, 'cancelled')
  assert.equal(parsed.snapshot, null)
  assert.equal(state.writes, 1)
  assert.equal(state.observes, 1)
  assert.equal(receiptOf(out).dispatched, true)
})

test('a failed read-back is still a fresh observation and keeps the failure status', async () => {
  const { state, observe, element } = setup()
  const { value: first } = await observe()
  const out = await element({
    snapshot: first.snapshot, element: 1, action: 'click', expectState: 'selected', observeAfter: true,
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.actionStatus, 'dispatched')
  assert.equal(parsed.verified, false)
  assert.equal(parsed.observationStatus, 'fresh')
  assert.ok(parsed.snapshot)
  assert.equal(receiptOf(out).status, 'failed')
  assert.equal(receiptOf(out).dispatched, true)
  assert.equal(state.writes, 1)
  assert.equal(state.observes, 2)
})

test('unacknowledged and rejected actions do not trigger a second observation path', async () => {
  {
    const { state, observe, element } = setup()
    const { value: first } = await observe()
    state.actionReply = () => ({ dispatched: null })
    const out = await element({ snapshot: first.snapshot, element: 1, action: 'click', observeAfter: true })
    assert.equal(out.ok, false)
    assert.match(out.result, /Dispatch unknown/)
    assert.equal(state.observes, 1)
    assert.equal(state.calls.filter(call => call.operation === 'observe').length, 1)
  }
  {
    const { state, observe, element } = setup()
    const { value: first } = await observe()
    state.actionReply = () => ({ dispatched: true, rejected: true })
    const out = await element({ snapshot: first.snapshot, element: 1, action: 'click', observeAfter: true })
    assert.equal(out.ok, false)
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.actionStatus, 'rejected')
    assert.equal(parsed.verified, false)
    assert.equal(parsed.observationStatus, 'fresh')
    assert.equal(state.observes, 2)
    assert.equal(receiptOf(out).status, 'failed')
  }
})

test('invalid observeAfter is refused before touching the target', async () => {
  const { state, observe, element } = setup()
  const { value: first } = await observe()
  const out = await element({
    snapshot: first.snapshot, element: 1, action: 'click', observeAfter: 'yes',
  })
  assert.equal(out.ok, false)
  assert.match(out.result, /observeAfter must be a boolean/)
  assert.equal(state.writes, 0)
  assert.equal(state.observes, 1)
  const ok = await element({ snapshot: first.snapshot, element: 1, action: 'click' })
  assert.equal(ok.ok, true)
  assert.equal(state.writes, 1)
})
