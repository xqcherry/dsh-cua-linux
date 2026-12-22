import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus, release, arch } from 'node:os'
import { join } from 'node:path'

const metrics = ['totalMs', 'pluginMs', 'toolCalls', 'helperStarts', 'atspiRequests', 'resultBytes']
const round = n => n === null ? null : Math.round(n * 100) / 100
const reduction = (a, b) => a > 0 && b !== null ? 100 * (a - b) / a : null

function stats(values) {
  if (!values.length) return { median: null, p95: null }
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  return {
    median: values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2,
    p95: values[Math.ceil(values.length * 0.95) - 1],
  }
}

export function summarize({ runs, samples }) {
  assert.ok(Number.isSafeInteger(runs) && runs > 0 && samples.length === 2 * runs, 'Incomplete run')
  const groups = { baseline: [], workflow: [] }
  for (const [i, s] of samples.entries()) {
    assert.equal(s.iteration, Math.floor(i / 2))
    assert.equal(s.mode, [0, 3].includes(i % 4) ? 'baseline' : 'workflow')
    for (const k of metrics) {
      assert.ok(Number.isFinite(s[k]) && s[k] >= 0, k)
      if (!k.endsWith('Ms')) assert.ok(Number.isInteger(s[k]), k)
    }
    assert.ok(s.totalMs > 0)
    for (const k of ['executionError', 'verificationError']) {
      assert.ok(s[k] === null || (typeof s[k] === 'string' && s[k].length > 0), k)
    }
    assert.equal(s.success, s.executionError === null && s.verificationError === null)
    groups[s.mode].push(s)
  }
  const paired = []
  for (const [i, b] of groups.baseline.entries()) {
    const w = groups.workflow[i]
    if (b.success && w.success) paired.push(reduction(b.totalMs, w.totalMs))
  }
  const summary = {
    task: 'desktop-2048 apply+moves', backend: 'isolated-x11-cinnamon-gtk3', runs,
    pairedRuns: paired.length, pairedMedianTotalMsReductionPct: round(stats(paired).median),
    medianReductionPct: {},
  }
  for (const [mode, rows] of Object.entries(groups)) {
    const ok = rows.filter(s => s.success)
    summary[mode] = {
      runs, successCount: ok.length, failureCount: runs - ok.length, successRate: ok.length / runs,
      metrics: {},
    }
    for (const k of metrics) summary[mode].metrics[k] = stats(ok.map(s => s[k]))
  }
  for (const k of metrics) {
    const b = summary.baseline.metrics[k]
    const w = summary.workflow.metrics[k]
    summary.medianReductionPct[k] = round(reduction(b.median, w.median))
    for (const item of [b, w]) {
      item.median = round(item.median)
      item.p95 = round(item.p95)
    }
  }
  return summary
}

export function markdown(s) {
  const lines = [
    '# GTK 3 desktop 2048', '',
    ...['baseline', 'workflow'].map(m => `- ${m}: ${s[m].successCount}/${s.runs} successful`),
    `- Successful pairs: ${s.pairedRuns}/${s.runs}; median paired time reduction (%): ${s.pairedMedianTotalMsReductionPct ?? 'N/A'}`,
    '', 'Successful runs only. Positive reduction means a lower workflow value.', '',
    '| Metric | Baseline median | P95 | Workflow median | P95 | Median reduction (%) |',
    '|---|---:|---:|---:|---:|---:|',
  ]
  for (const k of metrics) {
    const a = s.baseline.metrics[k]
    const b = s.workflow.metrics[k]
    lines.push('| ' + [k, a.median, a.p95, b.median, b.p95, s.medianReductionPct[k]]
      .map(x => x ?? 'N/A').join(' | ') + ' |')
  }
  return lines.join('\n') + '\n'
}

function command(bin, ...args) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch { return null }
}

export function startReport(dir) {
  mkdirSync(dir, { mode: 0o700 })
  const files = ['scripts/bench-2048-desktop.mjs', 'scripts/desktop-report.mjs',
    'scripts/isolated-cinnamon.sh', 'scripts/fixtures/gtk2048.py', 'package-lock.json']
  const status = command('git', 'status', '--porcelain', '--', 'lib', 'index.js', ...files)
  const server = process.env.BENCH_SERVER
  const packages = ['cinnamon', 'gir1.2-gtk-3.0', 'gir1.2-atspi-2.0', 'at-spi2-core',
    'python3-gi', server === 'Xvfb' ? 'xvfb' : 'tigervnc-standalone-server']
  const environment = {
    startedAt: new Date().toISOString(), gitHead: command('git', 'rev-parse', 'HEAD'),
    modifiedSources: status === null ? null : Boolean(status),
    sha256: Object.fromEntries(files.map(f => [f, createHash('sha256').update(readFileSync(f)).digest('hex')])),
    os: command("lsb_release", "-ds"), kernel: release(), arch: arch(), cpu: cpus()[0]?.model,
    node: process.version, python: command('/usr/bin/python3', '--version'), server,
    packages: Object.fromEntries(packages.map(p => [p, command('dpkg-query', '-W', '-f=${Version}', p)])),
  }
  writeJSON(dir, 'environment', environment)
}

function writeJSON(dir, name, data) {
  writeFileSync(join(dir, name + '.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
}

export function finishReport(dir, raw) {
  writeJSON(dir, 'samples', raw)
  const summary = summarize(raw)
  writeJSON(dir, 'summary', summary)
  writeFileSync(join(dir, 'report.md'), markdown(summary), { flag: 'wx' })
  return summary
}
