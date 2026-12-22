// Opt-in paired benchmark under isolated-cinnamon.sh --bench-2048 [runs].
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from '../index.js'
import { atspiMetrics } from '../lib/atspi.js'
import { listWindows, close } from '../lib/x11.js'

assert.ok(process.env.DISPLAY && process.env.DISPLAY === process.env.CUA_PRIVATE_DISPLAY)
const runArg = process.argv.find(arg => arg.startsWith('--runs='))
const RUNS = Number(runArg?.slice(7) || process.env.BENCH_RUNS || 20)
assert.ok(Number.isInteger(RUNS) && RUNS > 0, 'runs must be a positive integer')

const tools = {}
apply({ tools: { register(tool) { tools[tool.name] = tool } } })
const gameScript = fileURLToPath(new URL('./fixtures/gtk2048.py', import.meta.url))
let stderr = ''
const game = spawn('/usr/bin/python3', [gameScript], {
  stdio: ['ignore', 'ignore', 'pipe'],
  env: { ...process.env, GTK_MODULES: 'gail:atk-bridge', NO_AT_BRIDGE: '0', PYTHONUNBUFFERED: '1' },
})
game.stderr.setEncoding('utf8')
game.stderr.on('data', chunk => { stderr += chunk })
const done = once(game, 'close').catch(() => {})

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  if (!sorted.length) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
}

function round(value) {
  return value === null ? null : Math.round(value * 100) / 100
}

function summarize(samples) {
  const successful = samples.filter(sample => sample.success)
  const metric = key => {
    const values = samples.map(sample => sample[key]).filter(value => typeof value === 'number')
    return { median: round(median(values)), p95: round(percentile(values, 0.95)) }
  }
  return {
    runs: samples.length,
    successCount: successful.length,
    successRate: samples.length ? successful.length / samples.length : 0,
    failureCount: samples.length - successful.length,
    metrics: Object.fromEntries(
      ['totalMs', 'pluginMs', 'toolCalls', 'helperStarts', 'atspiRequests', 'resultBytes']
        .map(key => [key, metric(key)]),
    ),
  }
}

try {
  let win
  for (let i = 0; i < 120 && !win; i++) {
    await sleep(100)
    const candidates = (await listWindows()).filter(entry => entry.pid === game.pid)
    if (candidates.length === 1) win = candidates[0]
  }
  assert.ok(win, `GTK 2048 window not found: ${stderr}`)
  const wid = win.wid

  async function rawTool(name, args) {
    return tools[name].execute({ wid, limit: 500, ...args }, {})
  }

  async function rawObserve(args = {}) {
    const out = await rawTool('cua_linux_observe', args)
    assert.ok(out.ok, out.result)
    return JSON.parse(out.result)
  }

  async function waitForControl(name, timeoutMs = 8000) {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      try {
        if ((await rawObserve({ name })).controls.some(control => control.name === name)) return
      } catch { /* helper not ready yet */ }
      await sleep(100)
    }
    throw new Error(`control "${name}" not found: ${stderr}`)
  }

  await waitForControl('玩家名')
  await waitForControl('自动保存')
  await waitForControl('开始游戏')
  await waitForControl('重置')

  async function resetGame() {
    const out = await tools.cua_linux_flow.execute({
      op: 'act', wid, mode: 'execute', timeoutMs: 5000,
      steps: [
        { op: 'click', name: '重置' },
        { op: 'wait', name: '等待开始', condition: 'showing', expected: true, timeoutMs: 2000 },
      ],
    })
    assert.ok(out.ok, out.result)
  }

  function findControl(view, name) {
    const control = view.controls.find(entry => entry.name === name)
    if (!control) throw new Error(`missing control "${name}"`)
    return control
  }

  async function callTool(sample, name, args) {
    sample.toolCalls++
    const start = performance.now()
    const out = await tools[name].execute({ wid, limit: 500, ...args }, {})
    sample.pluginMs += performance.now() - start
    sample.resultBytes += Buffer.byteLength(out.result || '')
    if (!out.ok) throw new Error(out.result)
    return out
  }

  async function observeTimed(sample, extra = {}) {
    const out = await callTool(sample, 'cua_linux_observe', extra)
    return JSON.parse(out.result)
  }

  async function observeUntil(sample, name, timeoutMs = 3000) {
    const end = performance.now() + timeoutMs
    for (;;) {
      const view = await observeTimed(sample)
      if (view.controls.some(control => control.name === name)) return view
      if (performance.now() >= end) throw new Error(`timeout waiting for ${name}`)
      await sleep(50)
    }
  }

  async function elementTimed(sample, args) {
    return callTool(sample, 'cua_linux_element', args)
  }

  async function runBaseline(sample) {
    let view = await observeTimed(sample)
    let control = findControl(view, '玩家名')
    await elementTimed(sample, { snapshot: view.snapshot, element: control.id, text: 'Cherry' })

    view = await observeTimed(sample)
    control = findControl(view, '自动保存')
    await elementTimed(sample, {
      snapshot: view.snapshot, element: control.id, action: 'click', expectState: 'checked',
    })

    view = await observeTimed(sample)
    control = findControl(view, '开始游戏')
    await elementTimed(sample, { snapshot: view.snapshot, element: control.id, action: 'click' })

    view = await observeUntil(sample, '游戏进行中')
    control = findControl(view, '向左')
    await elementTimed(sample, { snapshot: view.snapshot, element: control.id, action: 'click' })

    view = await observeUntil(sample, '移动次数 1')
    control = findControl(view, '向右')
    await elementTimed(sample, { snapshot: view.snapshot, element: control.id, action: 'click' })

    await observeUntil(sample, '移动次数 2')
  }

  async function runWorkflow(sample) {
    const applyOut = await callTool(sample, 'cua_linux_flow', {
      op: 'apply', mode: 'execute', timeoutMs: 10000,
      fields: [['玩家名', 'Cherry']],
      enable: ['自动保存'],
      submit: '开始游戏',
      until: '游戏进行中',
    })
    const applyResult = JSON.parse(applyOut.result)
    if (applyResult.status !== 'verified') throw new Error(applyOut.result)

    const actOut = await callTool(sample, 'cua_linux_flow', {
      op: 'act', mode: 'execute', timeoutMs: 10000,
      steps: [
        { op: 'click', name: '向左' },
        { op: 'wait', name: '移动次数 1', condition: 'showing', expected: true, timeoutMs: 3000 },
        { op: 'click', name: '向右' },
        { op: 'wait', name: '移动次数 2', condition: 'showing', expected: true, timeoutMs: 3000 },
      ],
    })
    const actResult = JSON.parse(actOut.result)
    if (!['verified', 'dispatched'].includes(actResult.status)) throw new Error(actOut.result)
  }

  async function verifyFinalState() {
    const entry = (await rawObserve({ name: '玩家名', textLimit: 64 })).controls
      .find(control => control.name === '玩家名')
    if (entry?.text !== 'Cherry') return false
    const autosave = (await rawObserve({ name: '自动保存' })).controls
      .find(control => control.name === '自动保存')
    if (autosave?.checked !== true) return false
    if (!(await rawObserve({ name: '移动次数 2' })).controls.some(control => control.name === '移动次数 2')) {
      return false
    }
    const board = (await rawObserve({ name: '棋盘' })).controls
      .find(control => control.name.startsWith('棋盘 '))
    if (!board) return false
    const values = board.name.replace('棋盘 ', '').split(',').map(Number)
    return values.length === 16 && values.filter(value => value > 0).length >= 2
  }

  const samples = { baseline: [], workflow: [] }
  const runners = { baseline: runBaseline, workflow: runWorkflow }
  for (let i = 0; i < RUNS; i++) {
    const order = i % 2 ? ['workflow', 'baseline'] : ['baseline', 'workflow']
    for (const mode of order) {
      await resetGame()
      const sample = {
        iteration: i, mode, toolCalls: 0, pluginMs: 0, resultBytes: 0,
        totalMs: 0, helperStarts: 0, atspiRequests: 0, success: false,
      }
      const starts0 = atspiMetrics.starts
      const requests0 = atspiMetrics.requests
      const t0 = performance.now()
      try {
        await runners[mode](sample)
        sample.totalMs = performance.now() - t0
      } catch {
        sample.totalMs = performance.now() - t0
      }
      sample.helperStarts = atspiMetrics.starts - starts0
      sample.atspiRequests = atspiMetrics.requests - requests0
      sample.success = await verifyFinalState().catch(() => false)
      samples[mode].push(sample)
    }
  }

  const baseSummary = summarize(samples.baseline)
  const flowSummary = summarize(samples.workflow)
  const paired = samples.baseline
    .filter(sample => sample.success)
    .map(sample => {
      const other = samples.workflow.find(entry => entry.iteration === sample.iteration && entry.success)
      return other ? { baselineMs: sample.totalMs, workflowMs: other.totalMs,
        reductionPct: ((sample.totalMs - other.totalMs) / sample.totalMs) * 100 } : null
    })
    .filter(Boolean)
  const reduction = (keyName) => {
    const base = baseSummary.metrics[keyName]?.median
    const flow = flowSummary.metrics[keyName]?.median
    return base && base > 0 && flow !== null ? ((base - flow) / base) * 100 : null
  }
  console.log(JSON.stringify({
    task: 'desktop-2048 apply+moves',
    backend: 'isolated-x11-cinnamon-gtk3',
    runs: RUNS,
    baseline: baseSummary,
    workflow: flowSummary,
    pairedRuns: paired.length,
    pairedMedianTotalMsReductionPct: round(median(paired.map(pair => pair.reductionPct))),
    medianReductionPct: {
      totalMs: round(reduction('totalMs')),
      pluginMs: round(reduction('pluginMs')),
      toolCalls: round(reduction('toolCalls')),
      helperStarts: round(reduction('helperStarts')),
      atspiRequests: round(reduction('atspiRequests')),
      resultBytes: round(reduction('resultBytes')),
    },
  }, null, 2))
} finally {
  game.kill()
  await done
  close()
}
