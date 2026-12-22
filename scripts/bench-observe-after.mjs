#!/usr/bin/env node
// Minimal paired benchmark for stage 0 / stage 1.
// Scenario: observe -> act -> re-observe -> act on second control -> confirm.
// Defaults to a simulated AT-SPI backend so it never touches the desktop.
// Records only metrics; control text and input values are not written to output.
import { performance } from 'node:perf_hooks'
import { apply } from '../index.js'

const WID = 12345
const PID = 4242
const CONTROL_NAMES = ['自动保存', '同步']

function abortError() {
  return Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
}

function createBackend() {
  const window = { wid: WID, pid: PID, title: 'Benchmark Settings', generation: 1 }
  const controls = CONTROL_NAMES.map((name, index) => ({
    path: `/bench/${index + 1}`,
    pid: PID,
    depth: 1,
    parentId: null,
    name,
    role: 'check box',
    enabled: true,
    showing: true,
    checked: false,
    selected: false,
    focused: false,
    editable: false,
    actions: ['click'],
    bounds: { x: 10, y: 10 + index * 30, width: 120, height: 24 },
  }))
  const metrics = { starts: 0, observe: 0, dispatched: 0, firstDispatchAt: null, windowLookups: 0 }

  function select(request) {
    const name = String(request.name || '').toLowerCase()
    const role = String(request.role || '').toLowerCase()
    const limit = Math.max(1, Math.min(500, request.limit ?? 120))
    const nodes = []
    let scanned = 0
    for (const control of controls.slice(0, limit)) {
      scanned++
      if (name && !control.name.toLowerCase().includes(name)) continue
      if (role && role !== control.role.toLowerCase()) continue
      if (request.interactive && !(control.editable || control.actions.length)) continue
      nodes.push({ ...control, actions: [...control.actions] })
    }
    return { nodes, scanned, truncated: controls.length > limit }
  }

  async function request(req, signal) {
    if (signal?.aborted) throw abortError()
    metrics.starts++
    if (req.operation === 'observe') {
      metrics.observe++
      return select(req)
    }
    const current = controls.find(c => c.path === req.node?.path && c.pid === req.node?.pid)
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
    if (req.operation !== 'action') throw new Error('Unsupported benchmark operation.')
    if (!current.enabled || !current.showing) throw new Error('The element is not enabled and showing.')
    if (!current.actions.includes(req.action)) throw new Error('Choose an action from the current observation.')
    metrics.dispatched++
    if (metrics.firstDispatchAt === null) metrics.firstDispatchAt = performance.now()
    if (req.action === 'click') current.checked = !current.checked
    if (req.expectState === undefined) return { dispatched: true }
    const expected = { checked: current.checked, selected: current.selected, focused: current.focused }
    return { dispatched: true, verified: !!expected[req.expectState] }
  }

  async function accessibleWindow() {
    metrics.windowLookups++
    return { ...window }
  }

  return { window, controls, metrics, request, accessibleWindow }
}

function loadTools(backend) {
  const tools = {}
  apply(
    { tools: { register(tool) { tools[tool.name] = tool } } },
    { accessibleWindow: backend.accessibleWindow, requestAtspi: backend.request },
  )
  return tools
}

function parseObservation(out) {
  if (!out?.ok) throw new Error('observation tool call failed')
  try {
    return JSON.parse(out.result)
  } catch {
    throw new Error('observation result was not JSON')
  }
}

async function runScenario(kind) {
  const backend = createBackend()
  const tools = loadTools(backend)
  const sample = { toolCalls: 0, resultBytes: 0, pluginMs: 0, verified: 0 }
  const start = performance.now()

  async function call(name, args) {
    sample.toolCalls++
    const t0 = performance.now()
    const out = await tools[name].execute(args, {})
    sample.pluginMs += performance.now() - t0
    sample.resultBytes += Buffer.byteLength(out?.result || '')
    return out
  }

  let snapshot, controls
  try {
    const first = parseObservation(await call('cua_linux_observe', { wid: WID }))
    snapshot = first.snapshot
    controls = first.controls

    async function clickNext(observeAfter) {
      const target = controls.find(control => control.checked === false)
      if (!target) throw new Error('missing unchecked control')
      const args = {
        wid: WID,
        snapshot,
        element: target.id,
        action: 'click',
        expectState: 'checked',
      }
      if (observeAfter) args.observeAfter = true
      const out = await call('cua_linux_element', args)
      if (!out?.ok) throw new Error('element tool call failed')
      if (observeAfter) {
        let parsed
        try {
          parsed = JSON.parse(out.result)
        } catch {
          throw new Error('observeAfter result was not JSON')
        }
        if (parsed.observationStatus !== 'fresh') throw new Error('observeAfter did not return a fresh observation')
        if (parsed.verified === true) sample.verified++
        snapshot = parsed.snapshot
        controls = parsed.controls
        return
      }
      if (/read-back matches/.test(out.result)) sample.verified++
    }

    if (kind === 'baseline') {
      await clickNext(false)
      const next = parseObservation(await call('cua_linux_observe', { wid: WID }))
      snapshot = next.snapshot
      controls = next.controls
      await clickNext(false)
      const final = parseObservation(await call('cua_linux_observe', { wid: WID }))
      controls = final.controls
    } else {
      await clickNext(true)
      await clickNext(true)
    }
  } catch {
    sample.success = false
    sample.totalMs = performance.now() - start
    sample.firstDispatchMs = backend.metrics.firstDispatchAt === null
      ? null : backend.metrics.firstDispatchAt - start
    sample.observeCount = backend.metrics.observe
    sample.helperStarts = backend.metrics.starts
    sample.dispatched = backend.metrics.dispatched
    return sample
  }

  sample.success = backend.controls.every(control => control.checked === true) &&
    backend.metrics.dispatched === 2 &&
    controls.filter(control => control.checked === true).length === 2
  sample.totalMs = performance.now() - start
  sample.firstDispatchMs = backend.metrics.firstDispatchAt === null
    ? null : backend.metrics.firstDispatchAt - start
  sample.observeCount = backend.metrics.observe
  sample.helperStarts = backend.metrics.starts
  sample.dispatched = backend.metrics.dispatched
  return sample
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  if (!sorted.length) return null
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[index]
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  if (!sorted.length) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

const METRICS = [
  'firstDispatchMs', 'totalMs', 'pluginMs', 'toolCalls', 'observeCount',
  'helperStarts', 'dispatched', 'verified', 'resultBytes',
]

function summarize(samples) {
  const successful = samples.filter(sample => sample.success)
  const values = name => samples.map(s => s[name]).filter(v => typeof v === 'number')
  const metrics = {}
  for (const name of METRICS) {
    metrics[name] = { median: median(values(name)), p95: percentile(values(name), 0.95) }
  }
  return {
    runs: samples.length,
    successRate: samples.length ? successful.length / samples.length : 0,
    successCount: successful.length,
    metrics,
    failureCount: samples.length - successful.length,
  }
}

async function main() {
  const args = process.argv.slice(2)
  let runs = 20
  let modes = ['baseline', 'candidate']
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/bench-observe-after.mjs [--runs=20] [--mode=baseline|candidate|both]')
      return
    }
    if (arg.startsWith('--runs=')) {
      const parsed = Number(arg.slice('--runs='.length))
      if (!Number.isInteger(parsed) || parsed < 1) throw new Error('--runs must be a positive integer')
      runs = parsed
    }
    if (arg.startsWith('--mode=')) {
      const mode = arg.slice('--mode='.length)
      if (mode === 'both') modes = ['baseline', 'candidate']
      else if (mode === 'baseline' || mode === 'candidate') modes = [mode]
      else throw new Error('--mode must be baseline, candidate or both')
    }
  }
  const samples = Object.fromEntries(modes.map(mode => [mode, []]))
  for (let i = 0; i < runs; i++) {
    const order = i % 2 ? [...modes].reverse() : modes
    for (const mode of order) {
      samples[mode].push(await runScenario(mode))
    }
  }
  const summary = Object.fromEntries(modes.map(mode => [mode, summarize(samples[mode])]))
  console.log(JSON.stringify({ backend: 'simulated-atspi', runs, scenarios: summary }, null, 2))
}

main().catch(error => {
  console.error(error?.message || String(error))
  process.exitCode = 1
})
