// Opt-in paired benchmark: CUA_CHROME=/path/to/chrome node scripts/bench-2048-browser.mjs [--runs=20]
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from '../index.js'
import { Cdp, launch, waitReady } from '../lib/cdp.js'

assert.ok(process.env.CUA_CHROME, 'Set CUA_CHROME to a Chromium executable')
const runArg = process.argv.find(arg => arg.startsWith('--runs='))
const RUNS = Number(runArg?.slice(7) || process.env.BENCH_RUNS || 20)
assert.ok(Number.isInteger(RUNS) && RUNS > 0, 'runs must be a positive integer')
const pageUrl = new URL('./fixtures/2048.html?seed=2048', import.meta.url).href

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
      ['totalMs', 'pluginMs', 'toolCalls', 'attaches', 'closes', 'sendCount', 'resultBytes']
        .map(key => [key, metric(key)]),
    ),
  }
}

let activeSample = null
const originalAttach = Cdp.prototype.attach
const originalClose = Cdp.prototype.close
const originalSend = Cdp.prototype.send
Cdp.prototype.attach = async function (...args) {
  if (activeSample) activeSample.attaches++
  return originalAttach.apply(this, args)
}
Cdp.prototype.close = function (...args) {
  if (activeSample) activeSample.closes++
  return originalClose.apply(this, args)
}
Cdp.prototype.send = function (...args) {
  if (activeSample) activeSample.sendCount++
  return originalSend.apply(this, args)
}

const child = await launch({ port: 0, headless: true })
child.ref()
const profile = child.profileDir
const done = once(child, 'close').catch(() => {})
let c
try {
  for (let i = 0; i < 100 && child.exitCode === null && !child.signalCode; i++) {
    const port = parseInt(await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => ''), 10)
    if (port) { c = new Cdp(port); break }
    await sleep(100)
  }
  assert.ok(c, 'No private browser endpoint')
  await waitReady(c.port, 5000, undefined, child)
  await c.attach()
  await c.navigate(pageUrl)
  const targetId = c.target.id
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })

  async function callTool(sample, name, args) {
    sample.toolCalls++
    const start = performance.now()
    const out = await tools[name].execute({ targetId, port: c.port, ...args }, {})
    sample.pluginMs += performance.now() - start
    sample.resultBytes += Buffer.byteLength(out.result || '')
    if (!out.ok) throw new Error(out.result)
    return out
  }

  async function runBaseline(sample) {
    await callTool(sample, 'cua_browser_click', { selector: '#new-game' })
    await callTool(sample, 'cua_browser_key', { key: 'ArrowLeft' })
    await callTool(sample, 'cua_browser_key', { key: 'ArrowRight' })
    const read = await callTool(sample, 'cua_browser_read', { selector: '#moves' })
    if (read.result.trim() !== '2') throw new Error(`unexpected moves text: ${read.result}`)
  }

  async function runWorkflow(sample) {
    const out = await callTool(sample, 'cua_browser_flow', {
      mode: 'execute', timeoutMs: 5000,
      steps: [
        { op: 'click', selector: '#new-game' },
        { op: 'key', key: 'ArrowLeft' },
        { op: 'key', key: 'ArrowRight' },
        { op: 'expect', selector: '#moves', text: '2', timeoutMs: 2000 },
      ],
    })
    const result = JSON.parse(out.result)
    if (result.status !== 'verified') throw new Error(out.result)
  }

  async function resetPage() {
    await c.evaluate("document.querySelector('#new-game').click()")
  }

  async function verifyFinalState() {
    const snapshot = await c.evaluate('window.__game.snapshot()')
    return snapshot.moves === 2 && snapshot.board.filter(value => value > 0).length >= 2
  }

  const samples = { baseline: [], workflow: [] }
  const runners = { baseline: runBaseline, workflow: runWorkflow }
  for (let i = 0; i < RUNS; i++) {
    const order = i % 2 ? ['workflow', 'baseline'] : ['baseline', 'workflow']
    for (const mode of order) {
      await resetPage()
      const sample = {
        iteration: i, mode, toolCalls: 0, pluginMs: 0, resultBytes: 0,
        attaches: 0, closes: 0, sendCount: 0, totalMs: 0, success: false,
      }
      activeSample = sample
      const t0 = performance.now()
      try {
        await runners[mode](sample)
        sample.totalMs = performance.now() - t0
      } catch {
        sample.totalMs = performance.now() - t0
      }
      activeSample = null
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
      return other ? {
        baselineMs: sample.totalMs,
        workflowMs: other.totalMs,
        reductionPct: ((sample.totalMs - other.totalMs) / sample.totalMs) * 100,
      } : null
    })
    .filter(Boolean)
  const reduction = keyName => {
    const base = baseSummary.metrics[keyName]?.median
    const flow = flowSummary.metrics[keyName]?.median
    return base && base > 0 && flow !== null ? ((base - flow) / base) * 100 : null
  }
  console.log(JSON.stringify({
    task: 'browser-2048 new-game+moves+verify',
    backend: 'headless-chromium-local-file',
    runs: RUNS,
    baseline: baseSummary,
    workflow: flowSummary,
    pairedRuns: paired.length,
    pairedMedianTotalMsReductionPct: round(median(paired.map(pair => pair.reductionPct))),
    medianReductionPct: {
      totalMs: round(reduction('totalMs')),
      pluginMs: round(reduction('pluginMs')),
      toolCalls: round(reduction('toolCalls')),
      attaches: round(reduction('attaches')),
      closes: round(reduction('closes')),
      sendCount: round(reduction('sendCount')),
      resultBytes: round(reduction('resultBytes')),
    },
  }, null, 2))
} finally {
  activeSample = null
  Cdp.prototype.attach = originalAttach
  Cdp.prototype.close = originalClose
  Cdp.prototype.send = originalSend
  c?.close()
  child.kill()
  await done
  for (let i = 0; i < 50 && await stat(profile).catch(() => null); i++) await sleep(50)
  await assert.rejects(stat(profile), { code: 'ENOENT' })
}
