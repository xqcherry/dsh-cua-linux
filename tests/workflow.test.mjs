import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { receiptOf } from '../lib/receipt.js'
import { compileWorkflow } from '../lib/flow/workflow.js'

function baseControl(name, overrides = {}) {
  return {
    path: `/${name}`, pid: 77, name, role: 'text', text: '',
    enabled: true, showing: true, checked: false, selected: false, focused: false,
    editable: true, actions: [], ...overrides,
  }
}

function setup(options = {}) {
  const state = {
    window: { wid: 55, pid: 77, title: 'Settings', generation: 1 },
    controls: [
      baseControl('用户名', { path: '/username', text: 'old' }),
      baseControl('城市', { path: '/city' }),
      baseControl('备注', { path: '/note' }),
      baseControl('自动保存', {
        path: '/autosave', role: 'check box', editable: false, actions: ['click'], checked: !!options.checked,
      }),
      baseControl('保存', {
        path: '/save', role: 'push button', editable: false, actions: ['click'],
      }),
    ],
    calls: [],
    writes: [],
    observeCalls: 0,
    truncated: !!options.truncated,
    noStatus: !!options.noStatus,
    failSetText: !!options.failSetText,
    setTextVerifiedNull: !!options.setTextVerifiedNull,
    beforeObserve: null,
    onWrite: options.onWrite || null,
    duplicateCity: !!options.duplicateCity,
    statusPresent: !!options.statusPresent,
  }
  if (state.duplicateCity) {
    state.controls.push(baseControl('城市', { path: '/city-2' }))
  }
  if (state.statusPresent) {
    state.controls.push(baseControl('设置已保存', {
      path: '/saved', role: 'label', editable: false, actions: [],
    }))
  }

  function observeNodes(req) {
    const name = String(req.name || '').toLowerCase()
    const role = String(req.role || '').toLowerCase()
    const limit = Math.max(1, Math.min(500, req.limit ?? 120))
    const textLimit = req.textLimit ?? 0
    const nodes = []
    let scanned = 0
    for (const control of state.controls.slice(0, limit)) {
      scanned++
      if (name && !control.name.toLowerCase().includes(name)) continue
      if (role && role !== control.role.toLowerCase()) continue
      if (req.interactive && !(control.editable || control.actions.length)) continue
      const node = {
        path: control.path, pid: control.pid, depth: 1, parentId: null,
        name: control.name, role: control.role,
        enabled: control.enabled, showing: control.showing, checked: control.checked,
        selected: control.selected, focused: control.focused, editable: control.editable,
        actions: [...control.actions],
        bounds: { x: 10, y: 10, width: 100, height: 24 },
      }
      if (textLimit > 0) {
        node.text = control.text.slice(0, textLimit)
        if (control.text.length > textLimit) node.textTruncated = true
      }
      nodes.push(node)
    }
    return { nodes, scanned, truncated: state.truncated || state.controls.length > limit }
  }

  async function request(req, signal) {
    state.calls.push(req)
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    if (req.operation === 'observe') {
      state.observeCalls++
      state.beforeObserve?.(state)
      return observeNodes(req)
    }
    const current = state.controls.find(control => control.path === req.node?.path && control.pid === req.node?.pid)
    if (!current) throw new Error('The element is no longer available. Observe the window again.')
    for (const key of ['name', 'role', 'actions']) {
      if (JSON.stringify(current[key]) !== JSON.stringify(req.node[key])) {
        throw new Error('The element changed. Observe the window again.')
      }
    }
    if (req.operation === 'state') {
      return Object.fromEntries(
        ['enabled', 'showing', 'checked', 'selected', 'focused', 'editable'].map(key => [key, current[key]]),
      )
    }
    if (!current.enabled || !current.showing) throw new Error('The element is not enabled and showing.')
    if (req.operation === 'action') {
      if (!current.actions.includes(req.action)) throw new Error('Choose an action from the current observation.')
      state.writes.push({ operation: 'action', name: current.name, action: req.action })
      state.onWrite?.(state, req, current)
      if (current.role === 'check box' && req.action === 'click') current.checked = !current.checked
      if (current.role === 'push button' && req.action === 'click' && !state.noStatus) {
        const existing = state.controls.find(control => control.name === '设置已保存')
        if (existing) existing.showing = true
        else state.controls.push(baseControl('设置已保存', { path: '/saved', role: 'label', editable: false, actions: [] }))
      }
      if (req.expectState === undefined) return { dispatched: true }
      return { dispatched: true, verified: current[req.expectState] === true }
    }
    if (req.operation === 'set_text') {
      if (!current.editable) throw new Error('The element has no readable editable text interface.')
      state.writes.push({ operation: 'set_text', name: current.name })
      state.onWrite?.(state, req, current)
      if (state.failSetText) return { dispatched: true, verified: false }
      current.text = req.text
      if (state.setTextVerifiedNull) return { dispatched: true }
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
    {
      accessibleWindow,
      requestAtspi: request,
      ...(options.withSession ? { withSession: options.withSession } : {}),
    },
  )
  const flow = (args, exec = {}) => tools.cua_linux_flow.execute({ wid: 55, ...args }, exec)
  return { state, tools, flow }
}

test('compileWorkflow defaults to preview, bounds steps and rejects script-like fields', () => {
  const plan = compileWorkflow({
    op: 'apply', wid: 55, fields: [['用户名', 'Cherry']], submit: '保存', until: '设置已保存',
  })
  assert.equal(plan.mode, 'preview')
  assert.equal(plan.timeoutMs, 30000)
  assert.equal(plan.steps.length, 2)
  assert.equal(plan.steps[0].op, 'set_text')
  assert.equal(plan.steps[1].op, 'submit')
  assert.equal(plan.steps[1].evidence, '设置已保存')
  assert.throws(() => compileWorkflow({ op: 'apply', wid: 55, fields: [['a', 'b']], script: '1' }), /unsupported field "script"/)
  assert.throws(
    () => compileWorkflow({ op: 'act', wid: 55, steps: Array.from({ length: 13 }, () => ({ op: 'click', name: 'x' })) }),
    /at most 12 steps/,
  )
  assert.throws(() => compileWorkflow({ op: 'apply', wid: 55, fields: [['a']] }), /pair/)
  assert.throws(() => compileWorkflow({ op: 'apply', wid: 55, fields: [['a', 'bad\0text']] }), /NUL/)
  assert.throws(() => compileWorkflow({ op: 'act', wid: 55, steps: [{ op: 'click', name: 'x', exec: 'x' }] }), /unsupported field "exec"/)
  assert.throws(() => compileWorkflow({ op: 'observe', wid: 55, timeoutMs: 30001 }), /between 1 and 30000/)
  assert.throws(() => compileWorkflow({ op: 'watch', wid: 55 }), /until/)
  const watch = compileWorkflow({ op: 'watch', wid: 55, until: '完成' })
  assert.equal(watch.steps[0].condition, 'showing')
  assert.equal(watch.steps[0].expected, true)
})

test('apply preview resolves controls, previews skips and never dispatches input', async () => {
  const { state, flow } = setup({ checked: true })
  const out = await flow({
    op: 'apply', wid: 55,
    fields: [['用户名', 'Cherry'], ['城市', 'Shanghai']],
    enable: ['自动保存'], submit: '保存', until: '设置已保存',
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'preview')
  assert.equal(parsed.dispatched, 0)
  assert.equal(parsed.blocked, false)
  assert.equal(state.writes.length, 0)
  assert.equal(parsed.steps.length, 4)
  assert.equal(parsed.steps[0].resolved, true)
  assert.equal(parsed.steps[0].textLength, 6)
  assert.equal(parsed.steps[2].wouldSkip, true)
  assert.equal(parsed.steps[3].resolved, true)
  assert.equal(out.result.includes('Cherry'), false)
  assert.equal(out.result.includes('Shanghai'), false)
  assert.equal(receiptOf(out).dispatched, false)
})

test('apply execute completes fields, checkbox, submit and independent success evidence', async () => {
  const { state, flow } = setup()
  const secret = '秘密🙂'
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute',
    fields: [['用户名', secret], ['城市', 'Shanghai'], ['备注', 'note']],
    enable: ['自动保存'], submit: '保存', until: '设置已保存',
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'verified')
  assert.equal(parsed.completed, 5)
  assert.equal(parsed.dispatched, 5)
  assert.equal(parsed.verified, 5)
  assert.equal(parsed.failedStep, null)
  assert.equal(parsed.steps.length, 5)
  assert.ok(parsed.steps.every(step => step.status === 'verified'))
  assert.equal(out.result.includes(secret), false)
  assert.equal(state.controls.find(control => control.name === '用户名').text, secret)
  assert.equal(state.controls.find(control => control.name === '城市').text, 'Shanghai')
  assert.equal(state.controls.find(control => control.name === '自动保存').checked, true)
  assert.ok(state.controls.some(control => control.name === '设置已保存'))
  assert.equal(state.writes.length, 5)
  assert.ok(state.writes.filter(write => write.name === '保存').length === 1)
  assert.equal(receiptOf(out).status, 'verified')
  assert.equal(receiptOf(out).dispatched, true)
})

test('apply skips an already checked enable control and still verifies the workflow', async () => {
  const { state, flow } = setup({ checked: true })
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute',
    fields: [['城市', 'Shanghai']], enable: ['自动保存'], submit: '保存', until: '设置已保存',
  })
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'verified')
  assert.equal(parsed.completed, 3)
  assert.equal(parsed.dispatched, 2)
  assert.equal(parsed.verified, 3)
  assert.equal(parsed.skipped, 1)
  assert.equal(parsed.steps[1].status, 'skipped')
  assert.equal(state.writes.some(write => write.name === '自动保存'), false)
})

test('ambiguous or truncated targets refuse before any dispatch', async () => {
  {
    const { state, flow } = setup({ duplicateCity: true })
    const out = await flow({
      op: 'apply', wid: 55, mode: 'execute', fields: [['城市', 'Shanghai']],
    })
    assert.equal(out.ok, false)
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'refused')
    assert.equal(parsed.dispatched, 0)
    assert.match(parsed.failedStep.reason, /AMBIGUOUS_CONTROL/)
    assert.equal(state.writes.length, 0)
    assert.equal(receiptOf(out).status, 'refused')
  }
  {
    const { state, flow } = setup({ truncated: true })
    const out = await flow({
      op: 'apply', wid: 55, mode: 'execute', fields: [['城市', 'Shanghai']],
    })
    assert.equal(out.ok, false)
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'refused')
    assert.equal(parsed.dispatched, 0)
    assert.match(parsed.failedStep.reason, /STOPPED_TRUNCATED/)
    assert.equal(state.writes.length, 0)
  }
})

test('read-back mismatch stops the workflow immediately', async () => {
  const { state, flow } = setup({ failSetText: true })
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute',
    fields: [['用户名', 'Cherry'], ['城市', 'Shanghai']], submit: '保存', until: '设置已保存',
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'failed')
  assert.equal(parsed.completed, 0)
  assert.equal(parsed.dispatched, 1)
  assert.equal(parsed.failedStep.index, 1)
  assert.equal(state.writes.length, 1)
  assert.equal(state.writes.some(write => write.name === '保存'), false)
  assert.equal(receiptOf(out).dispatched, true)
})

test('submit requires absent independent evidence and does not claim success without it', async () => {
  {
    const { state, flow } = setup({ statusPresent: true })
    const out = await flow({
      op: 'apply', wid: 55, mode: 'execute', submit: '保存', until: '设置已保存',
    })
    assert.equal(out.ok, false)
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'refused')
    assert.equal(parsed.dispatched, 0)
    assert.match(parsed.failedStep.reason, /EVIDENCE_PRESENT/)
    assert.equal(state.writes.length, 0)
  }
  {
    const { state, flow } = setup({ noStatus: true })
    const out = await flow({
      op: 'apply', wid: 55, mode: 'execute', timeoutMs: 120, submit: '保存', until: '设置已保存',
    })
    assert.equal(out.ok, false)
    const parsed = JSON.parse(out.result)
    assert.ok(['failed', 'timeout'].includes(parsed.status))
    assert.equal(parsed.dispatched, 1)
    assert.equal(parsed.verified, 0)
    assert.equal(state.writes.length, 1)
  }
  {
    const { flow } = setup()
    const out = await flow({ op: 'apply', wid: 55, mode: 'execute', submit: '保存' })
    assert.equal(out.ok, true)
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'dispatched')
    assert.equal(parsed.verified, 0)
    assert.equal(parsed.dispatched, 1)
  }
})

test('act supports explicit click, state, wait and post-action verification', async () => {
  const { state, flow } = setup()
  const out = await flow({
    op: 'act', wid: 55, mode: 'execute', timeoutMs: 2000,
    steps: [
      { op: 'set_text', name: '城市', text: 'Shanghai' },
      { op: 'click', name: '自动保存', expectState: 'checked' },
      { op: 'state', name: '自动保存', condition: 'checked', expected: true },
      { op: 'click', name: '保存' },
      { op: 'wait', name: '设置已保存', condition: 'showing', expected: true, timeoutMs: 500 },
    ],
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'dispatched')
  assert.equal(parsed.completed, 5)
  assert.equal(parsed.dispatched, 3)
  assert.equal(parsed.steps[0].status, 'verified')
  assert.equal(parsed.steps[1].status, 'verified')
  assert.equal(parsed.steps[2].status, 'verified')
  assert.equal(parsed.steps[3].status, 'dispatched')
  assert.equal(parsed.steps[4].status, 'verified')
  assert.equal(state.controls.find(control => control.name === '城市').text, 'Shanghai')
  assert.equal(state.controls.find(control => control.name === '自动保存').checked, true)
  assert.equal(state.writes.length, 3)
})

test('act refuses an explicit unavailable action before dispatch', async () => {
  const { state, flow } = setup()
  const out = await flow({
    op: 'act', wid: 55, mode: 'execute',
    steps: [{ op: 'click', name: '保存', action: 'toggle' }],
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'refused')
  assert.equal(parsed.dispatched, 0)
  assert.match(parsed.failedStep.reason, /NO_ACTION/)
  assert.equal(state.writes.length, 0)
})

test('watch waits for a control state and reports timeout without dispatching', async () => {
  {
    const { state, flow } = setup()
    const control = baseControl('任务完成', { path: '/done', role: 'label', showing: false, editable: false })
    state.controls.push(control)
    let observes = 0
    state.beforeObserve = () => {
      observes++
      if (observes >= 2) control.showing = true
    }
    const out = await flow({ op: 'watch', wid: 55, until: '任务完成', timeoutMs: 1000 })
    assert.equal(out.ok, true)
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'verified')
    assert.equal(parsed.verified, 1)
    assert.equal(parsed.dispatched, 0)
    assert.equal(state.writes.length, 0)
  }
  {
    const { state, flow } = setup()
    state.controls.push(baseControl('永远不会出现', {
      path: '/never', role: 'label', showing: false, editable: false,
    }))
    const out = await flow({ op: 'watch', wid: 55, until: '永远不出现', timeoutMs: 120 })
    assert.equal(out.ok, false)
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'timeout')
    assert.equal(parsed.dispatched, 0)
    assert.equal(state.writes.length, 0)
  }
})

test('cancellation after a dispatched step stops later input and keeps the dispatch count', async () => {
  const controller = new AbortController()
  const { state, flow } = setup({
    onWrite: () => controller.abort(),
  })
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute',
    fields: [['用户名', 'Cherry'], ['城市', 'Shanghai']], submit: '保存', until: '设置已保存',
  }, { signal: controller.signal })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'cancelled')
  assert.equal(parsed.dispatched, 1)
  assert.equal(parsed.completed, 1)
  assert.equal(state.writes.length, 1)
  assert.equal(receiptOf(out).dispatched, true)
})

test('observe op returns the observation snapshot inside the workflow envelope', async () => {
  const { state, flow } = setup()
  const out = await flow({ op: 'observe', wid: 55 })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'observed')
  assert.ok(parsed.snapshot)
  assert.equal(parsed.controls.length, state.controls.length)
  assert.equal(parsed.dispatched, 0)
  assert.equal(parsed.metrics.observeCount, 1)
  assert.equal(state.writes.length, 0)
})

test('set_text skips a field that already holds the requested text', async () => {
  const { state, flow } = setup()
  state.controls.find(control => control.name === '城市').text = 'Shanghai'
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute',
    fields: [['城市', 'Shanghai'], ['用户名', 'Cherry']],
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'verified')
  assert.equal(parsed.completed, 2)
  assert.equal(parsed.dispatched, 1)
  assert.equal(parsed.verified, 2)
  assert.equal(parsed.skipped, 1)
  assert.equal(parsed.steps[0].status, 'skipped')
  assert.deepEqual(state.writes.map(write => write.name), ['用户名'])
  assert.equal(state.controls.find(control => control.name === '用户名').text, 'Cherry')
})

test('fallback text read-back re-observes and rebinds the same control', async () => {
  const { state, flow } = setup({ setTextVerifiedNull: true })
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute', fields: [['城市', 'Shanghai']],
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'verified')
  assert.equal(parsed.dispatched, 1)
  assert.equal(parsed.verified, 1)
  assert.equal(parsed.metrics.observeCount, 2)
  assert.equal(state.controls.find(control => control.name === '城市').text, 'Shanghai')
})

test('unexpected control property changes after dispatch stop later input', async () => {
  const { state, flow } = setup({
    onWrite: (s, req, current) => {
      if (current.name !== '自动保存') return
      const control = s.controls.find(entry => entry.name === '自动保存')
      control.path = '/autosave-moved'
    },
  })
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute',
    enable: ['自动保存'], submit: '保存', until: '设置已保存',
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'failed')
  assert.equal(parsed.dispatched, 1)
  assert.match(parsed.failedStep.reason, /CONTROL_CHANGED/)
  assert.equal(state.writes.length, 1)
  assert.equal(state.writes.some(write => write.name === '保存'), false)
})

test('a duplicate same-name control appearing after dispatch stops later input', async () => {
  const { state, flow } = setup({
    onWrite: (s, req, current) => {
      if (current.name !== '自动保存') return
      s.controls.push(baseControl('自动保存', {
        path: '/autosave-2', role: 'check box', editable: false, actions: ['click'],
      }))
    },
  })
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute',
    enable: ['自动保存'], submit: '保存', until: '设置已保存',
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'failed')
  assert.equal(parsed.dispatched, 1)
  assert.match(parsed.failedStep.reason, /AMBIGUOUS_CONTROL/)
  assert.equal(state.writes.length, 1)
  assert.equal(state.writes.some(write => write.name === '保存'), false)
})

test('menu navigation waits for the target item and verifies a later state', async () => {
  const { state, flow } = setup({
    onWrite: (s, req, current) => {
      if (current.name === '打开菜单') {
        s.controls.push(baseControl('导出', {
          path: '/export', role: 'menu item', editable: false, actions: ['click'],
        }))
      }
      if (current.name === '导出') {
        s.controls.push(baseControl('导出完成', {
          path: '/export-done', role: 'label', editable: false, actions: [],
        }))
      }
    },
  })
  state.controls.push(baseControl('打开菜单', {
    path: '/menu', role: 'push button', editable: false, actions: ['click'],
  }))
  const out = await flow({
    op: 'act', wid: 55, mode: 'execute', timeoutMs: 2000,
    steps: [
      { op: 'click', name: '打开菜单' },
      { op: 'wait', name: '导出', condition: 'showing', expected: true, timeoutMs: 500 },
      { op: 'click', name: '导出' },
      { op: 'wait', name: '导出完成', condition: 'showing', expected: true, timeoutMs: 500 },
    ],
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'dispatched')
  assert.equal(parsed.completed, 4)
  assert.equal(parsed.dispatched, 2)
  assert.equal(parsed.verified, 2)
  assert.equal(parsed.steps[1].status, 'verified')
  assert.equal(parsed.steps[3].status, 'verified')
  assert.equal(state.writes.filter(write => write.name === '导出').length, 1)
  assert.equal(parsed.metrics.observeCount, 3)
})

test('entered text equal to the evidence label is not accepted as save success', async () => {
  const { state, flow } = setup({ noStatus: true })
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute', timeoutMs: 120,
    fields: [['用户名', '设置已保存']], submit: '保存', until: '设置已保存',
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.ok(['failed', 'timeout'].includes(parsed.status))
  assert.equal(parsed.status === 'verified', false)
  assert.equal(state.controls.find(control => control.name === '用户名').text, '设置已保存')
  assert.equal(state.writes.length, 2)
})

test('an unreadable checkbox state stops before dispatch', async () => {
  const { state, flow } = setup()
  delete state.controls.find(control => control.name === '自动保存').checked
  const out = await flow({
    op: 'apply', wid: 55, mode: 'execute', enable: ['自动保存'],
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'refused')
  assert.equal(parsed.dispatched, 0)
  assert.match(parsed.failedStep.reason, /STATE_UNKNOWN/)
  assert.equal(state.writes.length, 0)
})

test('workflow observations are reused across read-only steps until an input invalidates them', async () => {
  const { state, flow } = setup()
  const out = await flow({
    op: 'act', wid: 55, mode: 'execute',
    steps: [
      { op: 'state', name: '自动保存', condition: 'checked', expected: false },
      { op: 'click', name: '自动保存', expectState: 'checked' },
      { op: 'state', name: '自动保存', condition: 'checked', expected: true },
    ],
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'verified')
  assert.equal(parsed.metrics.observeCount, 2)
  assert.equal(parsed.metrics.waitCount, 1)
  assert.equal(state.writes.length, 1)
})

test('a workflow runs inside the injected session lifecycle exactly once', async () => {
  let entered = 0
  let exited = 0
  const { flow } = setup({
    withSession: async (fn) => {
      entered++
      try {
        return await fn()
      } finally {
        exited++
      }
    },
  })
  const out = await flow({ op: 'observe', wid: 55 })
  assert.equal(out.ok, true)
  assert.equal(entered, 1)
  assert.equal(exited, 1)
})
