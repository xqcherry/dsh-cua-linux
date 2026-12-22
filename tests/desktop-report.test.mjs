import assert from 'node:assert/strict'
import { test } from 'node:test'
import { markdown, summarize } from '../scripts/desktop-report.mjs'

function paired(...times) {
  return {
    runs: times.length / 2,
    samples: times.map((totalMs, i) => ({
      iteration: Math.floor(i / 2), mode: ['baseline', 'workflow', 'workflow', 'baseline'][i % 4],
      totalMs, pluginMs: totalMs, toolCalls: 1, helperStarts: 0, atspiRequests: 1, resultBytes: 1,
      success: true, executionError: null, verificationError: null,
    })),
  }
}

test('desktop: distinguish ratio of medians from median of paired reductions', () => {
  const s = summarize(paired(100, 50, 400, 200))
  assert.deepEqual(s.baseline.metrics.totalMs, { median: 150, p95: 200 })
  assert.equal(s.medianReductionPct.totalMs, -50)
  assert.equal(s.pairedMedianTotalMsReductionPct, -25)
  assert.equal(s.medianReductionPct.helperStarts, null)
  assert.equal(s.pairedRuns, 2)
})

test('desktop: execution and verification failures stay in counts but not timings', () => {
  const raw = paired(1, 20, 999, 40, 60, 30)
  Object.assign(raw.samples[0], { executionError: 'timeout', success: false })
  Object.assign(raw.samples[2], { verificationError: 'move-count', success: false })
  const s = summarize(raw)
  assert.equal(s.baseline.failureCount, 1)
  assert.equal(s.workflow.successRate, 2 / 3)
  assert.equal(s.pairedRuns, 1)
  assert.equal(s.pairedMedianTotalMsReductionPct, 50)
  assert.equal(s.baseline.metrics.totalMs.median, 50)
  assert.equal(s.workflow.metrics.totalMs.p95, 30)
})

test('desktop: no successful pairs never implies a speedup', () => {
  const raw = paired(10, 20)
  Object.assign(raw.samples[1], { executionError: 'failed', success: false })
  const s = summarize(raw)
  assert.equal(s.pairedRuns, 0)
  assert.equal(s.workflow.metrics.totalMs.median, null)
  assert.equal(s.medianReductionPct.totalMs, null)
  assert.equal(s.pairedMedianTotalMsReductionPct, null)
  assert.match(markdown(s), /N\/A/)
})

test('desktop: reject broken order, missing samples, invalid totals and inconsistent success', () => {
  for (const change of [{ mode: 'workflow' }, { iteration: 2 }, { success: false }, { totalMs: -1 }]) {
    const raw = paired(10, 20)
    Object.assign(raw.samples[0], change)
    assert.throws(() => summarize(raw))
  }
  assert.throws(() => summarize({ runs: 2, samples: paired(10, 20).samples }))
})
