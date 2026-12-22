import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { Cdp } from '../lib/cdp.js'
import { compileBrowserFlow, runBrowserFlow } from '../lib/flow/browser.js'
import { markDispatch, receiptOf, refusal } from '../lib/receipt.js'

function makePage() {
  return {
    doc: { id: 'main', loaderId: 'first' },
    elements: {
      '#username': [{ visible: true, editable: true, value: '', text: '' }],
      '#city': [{ visible: true, editable: true, value: '', text: '' }],
      '#save': [{ visible: true, editable: false, value: '', text: 'Save' }],
      '#nav': [{ visible: true, editable: false, value: '', text: 'Next' }],
      '#success': [],
    },
    events: [],
    withTabArgs: null,
    closed: 0,
  }
}

function selectorOf(expression) {
  const match = expression.match(/document\.querySelectorAll\(("(?:[^"\\]|\\.)*")\)/)
  return match ? JSON.parse(match[1]) : null
}

function expectedTextOf(expression) {
  const match = expression.match(/const expected = (null|"(?:[^"\\]|\\.)*");/)
  return match ? JSON.parse(match[1]) : null
}

function evaluatePage(page, expression) {
  const selector = selectorOf(expression)
  const matches = page.elements[selector] || []
  if (expression.includes('if (expected !== null)')) {
    if (matches.length === 0) return 'missing'
    if (matches.length > 1) return 'ambiguous'
    const element = matches[0]
    if (!element.visible) return 'hidden'
    const expected = expectedTextOf(expression)
    if (expected !== null && !(element.text || '').includes(expected)) return 'text'
    return 'ok'
  }
  if (matches.length === 0) return 'missing'
  if (matches.length > 1) return 'ambiguous'
  const element = matches[0]
  if (element.disabled) return 'disabled'
  if (expression.includes('if (true &&') && !element.editable) return 'not-editable'
  if (!element.visible) return 'not-visible'
  if (element.obscured) return 'obscured'
  return 'ok'
}

function selectorForTarget(target) {
  return typeof target === 'string' ? target : target.selector
}

function setup(options = {}) {
  const page = makePage()
  if (options.initialSuccess) {
    page.elements['#success'] = [{ visible: true, text: 'Saved' }]
  }
  if (options.duplicateCity) {
    page.elements['#city'].push({ visible: true, editable: true, value: '', text: '' })
  }
  if (options.noSuccess) {
    page.elements['#success'] = []
  }
  const refs = {
    async resolve(c, args) {
      if (page.doc.loaderId !== 'first') {
        throw refusal('STALE_REF: run cua_browser_observe again before acting.')
      }
      if (args.ref === 'stale') throw refusal('STALE_REF: run cua_browser_observe again before acting.')
      return { objectId: `obj-${args.ref}`, selector: args.ref === 'nav' ? '#nav' : '#username' }
    },
  }
  function makeCdp() {
    const c = {
      port: 9222,
      target: { id: 'tab-A', url: 'https://example.test/' },
      closed: false,
      async documentIdentity() {
        if (this.closed) throw new Error('CDP 连接已关闭')
        return { ...page.doc }
      },
      async evaluate(expression) {
        if (this.closed) throw new Error('CDP 连接已关闭')
        return evaluatePage(page, expression)
      },
      async fill(target, text) {
        if (this.closed) throw new Error('CDP 连接已关闭')
        const selector = selectorForTarget(target)
        const matches = page.elements[selector] || []
        if (matches.length === 0) throw refusal('ELEMENT_NOT_FOUND: ...')
        if (matches.length > 1) throw refusal('AMBIGUOUS_ELEMENT: ...')
        const element = matches[0]
        if (!element.editable) throw refusal('NOT_EDITABLE: ...')
        if (!element.visible) throw refusal('NOT_VISIBLE: ...')
        if (element.obscured) throw refusal('OBSCURED: ...')
        page.events.push({ op: 'fill', selector, text })
        element.value = text
        if (options.disconnectAfterFill) {
          markDispatch()
          this.closed = true
          throw new Error('CDP 连接已关闭')
        }
      },
      async readField(target) {
        if (this.closed) throw new Error('CDP 连接已关闭')
        const selector = selectorForTarget(target)
        const matches = page.elements[selector] || []
        return matches.length === 1 && matches[0].visible ? matches[0].value : null
      },
      async click(target) {
        if (this.closed) throw new Error('CDP 连接已关闭')
        const selector = selectorForTarget(target)
        const matches = page.elements[selector] || []
        if (matches.length === 0) throw refusal('ELEMENT_NOT_FOUND: ...')
        if (matches.length > 1) throw refusal('AMBIGUOUS_ELEMENT: ...')
        if (!matches[0].visible) throw refusal('NOT_VISIBLE: ...')
        page.events.push({ op: 'click', selector })
        if (selector === '#save') {
          if (!options.noSuccess) {
            page.elements['#success'] = [{ visible: true, text: options.successText ?? 'Saved' }]
          }
          if (options.navigateOnSave) page.doc = { id: 'main', loaderId: 'second' }
        }
        if (selector === '#nav') page.doc = { id: 'main', loaderId: 'second' }
        if (options.disconnectAfterClick) {
          markDispatch()
          this.closed = true
          throw new Error('CDP 连接已关闭')
        }
      },
      async press(key) {
        if (this.closed) throw new Error('CDP 连接已关闭')
        page.events.push({ op: 'key', key })
        if (options.disconnectAfterKey) {
          markDispatch()
          this.closed = true
          throw new Error('CDP 连接已关闭')
        }
      },
      close() {
        page.closed++
        this.closed = true
      },
    }
    return c
  }
  async function withTab(args, exec, fn) {
    page.withTabArgs = args
    if (options.attachError) throw options.attachError
    const c = makeCdp()
    page.cdp = c
    try {
      return await fn(c)
    } finally {
      c.close()
    }
  }
  const run = (args, exec = {}) => runBrowserFlow(compileBrowserFlow(args), exec, { withTab, refs })
  return { page, run }
}

test('compileBrowserFlow validates targets, steps and structured fields', () => {
  const plan = compileBrowserFlow({
    targetId: 'tab-A', steps: [{ op: 'fill', selector: '#a', text: 'x' }],
  })
  assert.equal(plan.mode, 'preview')
  assert.equal(plan.timeoutMs, 30000)
  assert.equal(plan.port, 9222)
  assert.throws(() => compileBrowserFlow({ steps: [{ op: 'click', selector: '#a' }] }), /targetId/)
  assert.throws(() => compileBrowserFlow({ tab: 'x', steps: [] }), /between 1 and 12/)
  assert.throws(() => compileBrowserFlow({ targetId: 'A', script: '1', steps: [{ op: 'click', selector: '#a' }] }), /unsupported field "script"/)
  assert.throws(() => compileBrowserFlow({ targetId: 'A', steps: [{ op: 'fill', text: 'x' }] }), /exactly one selector or ref/)
  assert.throws(() => compileBrowserFlow({ targetId: 'A', steps: [{ op: 'click', selector: '#a', text: 'x' }] }), /text is not valid/)
  assert.throws(() => compileBrowserFlow({ targetId: 'A', steps: [{ op: 'key', key: 'F5' }] }), /key must be one of/)
  assert.throws(() => compileBrowserFlow({ targetId: 'A', steps: [{ op: 'expect', selector: '.ok', timeoutMs: 0 }] }), /between 1 and 30000/)
  assert.throws(
    () => compileBrowserFlow({ targetId: 'A', steps: Array.from({ length: 13 }, () => ({ op: 'click', selector: '#a' })) }),
    /at most 12 steps/,
  )
})

test('browser flow preview validates selectors without dispatching input', async () => {
  const { page, run } = setup()
  const out = await run({
    targetId: 'tab-A',
    steps: [
      { op: 'fill', selector: '#username', text: 'secret-value' },
      { op: 'click', selector: '#save' },
      { op: 'expect', selector: '#success' },
    ],
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'preview')
  assert.equal(parsed.blocked, false)
  assert.equal(parsed.dispatched, 0)
  assert.equal(parsed.steps.length, 3)
  assert.equal(parsed.steps[0].textLength, 12)
  assert.equal(parsed.steps[2].matches, false)
  assert.equal(out.result.includes('secret-value'), false)
  assert.equal(page.events.length, 0)
  assert.equal(page.withTabArgs.targetId, 'tab-A')
  assert.equal(page.closed, 1)
})

test('browser flow preview reports duplicate selectors as blocked', async () => {
  const { page, run } = setup({ duplicateCity: true })
  const out = await run({
    targetId: 'tab-A',
    steps: [{ op: 'fill', selector: '#city', text: 'Shanghai' }],
  })
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'preview')
  assert.equal(parsed.blocked, true)
  assert.equal(parsed.steps[0].status, 'blocked')
  assert.match(parsed.steps[0].issue, /AMBIGUOUS/)
  assert.equal(page.events.length, 0)
})

test('browser flow fills multiple fields, submits and verifies a dynamic success node', async () => {
  const { page, run } = setup()
  const out = await run({
    targetId: 'tab-A', mode: 'execute',
    steps: [
      { op: 'fill', selector: '#username', text: 'Cherry' },
      { op: 'fill', selector: '#city', text: 'Shanghai' },
      { op: 'click', selector: '#save' },
      { op: 'expect', selector: '#success', text: 'Saved', timeoutMs: 500 },
    ],
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'verified')
  assert.equal(parsed.completed, 4)
  assert.equal(parsed.dispatched, 3)
  assert.equal(parsed.verified, 3)
  assert.equal(parsed.failedStep, null)
  assert.deepEqual(parsed.steps.map(step => step.status), ['verified', 'verified', 'dispatched', 'verified'])
  assert.equal(page.elements['#username'][0].value, 'Cherry')
  assert.equal(page.elements['#city'][0].value, 'Shanghai')
  assert.deepEqual(page.events.map(event => event.selector), ['#username', '#city', '#save'])
  assert.equal(receiptOf(out).status, 'verified')
  assert.equal(page.closed, 1)
})

test('browser flow stops on duplicate targets before any input', async () => {
  const { page, run } = setup({ duplicateCity: true })
  const out = await run({
    targetId: 'tab-A', mode: 'execute',
    steps: [
      { op: 'fill', selector: '#username', text: 'Cherry' },
      { op: 'fill', selector: '#city', text: 'Shanghai' },
      { op: 'click', selector: '#save' },
    ],
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'failed')
  assert.equal(parsed.dispatched, 1)
  assert.equal(parsed.steps[1].status, 'refused')
  assert.match(parsed.failedStep.reason, /AMBIGUOUS_ELEMENT/)
  assert.deepEqual(page.events.map(event => event.selector), ['#username'])
})

test('a disconnect after sending input never replays the action', async () => {
  {
    const { page, run } = setup({ disconnectAfterClick: true })
    const out = await run({
      targetId: 'tab-A', mode: 'execute',
      steps: [
        { op: 'click', selector: '#save' },
        { op: 'expect', selector: '#success' },
      ],
    })
    assert.equal(out.ok, false)
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'failed')
    assert.equal(parsed.dispatched, 1)
    assert.deepEqual(page.events.map(event => event.selector), ['#save'])
    assert.equal(receiptOf(out).dispatched, true)
  }
  {
    const { page, run } = setup({ disconnectAfterFill: true })
    const out = await run({
      targetId: 'tab-A', mode: 'execute',
      steps: [{ op: 'fill', selector: '#username', text: 'Cherry' }],
    })
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'failed')
    assert.equal(parsed.dispatched, 1)
    assert.equal(page.events.length, 1)
    assert.equal(receiptOf(out).dispatched, true)
  }
  {
    const { page, run } = setup({ disconnectAfterKey: true })
    const out = await run({
      targetId: 'tab-A', mode: 'execute',
      steps: [{ op: 'key', key: 'Enter' }],
    })
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'failed')
    assert.equal(parsed.dispatched, 1)
    assert.deepEqual(page.events, [{ op: 'key', key: 'Enter' }])
  }
})

test('navigation invalidates an observed ref before the next input', async () => {
  const { page, run } = setup()
  const out = await run({
    targetId: 'tab-A', mode: 'execute',
    steps: [
      { op: 'fill', ref: 'username', text: 'Cherry' },
      { op: 'click', selector: '#nav' },
      { op: 'click', ref: 'nav' },
    ],
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'failed')
  assert.equal(parsed.documentChanges, 1)
  assert.equal(parsed.dispatched, 2)
  assert.match(parsed.failedStep.reason, /STALE_REF/)
  assert.deepEqual(page.events.map(event => event.op), ['fill', 'click'])
})

test('wrong or closed tab refuses before opening input', async () => {
  const { page, run } = setup({ attachError: refusal('TARGET_CLOSED: listed tab no longer exists.') })
  const out = await run({
    targetId: 'tab-B', mode: 'execute',
    steps: [{ op: 'fill', selector: '#username', text: 'Cherry' }],
  })
  assert.equal(out.ok, false)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'refused')
  assert.equal(parsed.dispatched, 0)
  assert.match(parsed.failedStep.reason, /TARGET_CLOSED/)
  assert.equal(page.events.length, 0)
})

test('expect timeout and cancellation dispatch no extra input', async () => {
  {
    const { page, run } = setup({ noSuccess: true })
    const out = await run({
      targetId: 'tab-A', mode: 'execute', timeoutMs: 120,
      steps: [
        { op: 'click', selector: '#save' },
        { op: 'expect', selector: '#success', timeoutMs: 80 },
      ],
    })
    const parsed = JSON.parse(out.result)
    assert.ok(['failed', 'timeout'].includes(parsed.status))
    assert.equal(parsed.dispatched, 1)
    assert.deepEqual(page.events.map(event => event.selector), ['#save'])
  }
  {
    const controller = new AbortController()
    controller.abort(new Error('user cancelled'))
    const { page, run } = setup()
    const out = await run({
      targetId: 'tab-A', mode: 'execute',
      steps: [{ op: 'fill', selector: '#username', text: 'Cherry' }],
    }, { signal: controller.signal })
    const parsed = JSON.parse(out.result)
    assert.equal(parsed.status, 'cancelled')
    assert.equal(parsed.dispatched, 0)
    assert.equal(page.events.length, 0)
  }
})

test('the registered cua_browser_flow tool uses one connection and releases it', async t => {
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  let opened = 0
  let closed = 0
  t.mock.method(Cdp.prototype, 'attach', async function (_, id) {
    opened++
    this.target = { id, url: 'https://example.test/' }
    return this.target
  })
  t.mock.method(Cdp.prototype, 'documentIdentity', async () => ({ id: 'main', loaderId: 'first' }))
  t.mock.method(Cdp.prototype, 'evaluate', async () => 'ok')
  const originalClose = Cdp.prototype.close
  t.mock.method(Cdp.prototype, 'close', function () {
    closed++
    originalClose.call(this)
  })
  const out = await tools.cua_browser_flow.execute({
    targetId: 'tab-A',
    steps: [{ op: 'fill', selector: '#username', text: 'Cherry' }],
  })
  assert.equal(out.ok, true)
  const parsed = JSON.parse(out.result)
  assert.equal(parsed.status, 'preview')
  assert.equal(parsed.dispatched, 0)
  assert.equal(opened, 1)
  assert.equal(closed, 1)
})
