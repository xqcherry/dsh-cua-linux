import { performance } from 'node:perf_hooks'

// Small, allocation-light counters for one workflow invocation. Values never
// include control text or entered text.
export function createMetrics({ now = () => performance.now() } = {}) {
  const start = now()
  const counts = { observeCount: 0, dispatchCount: 0, verifyCount: 0, waitCount: 0 }
  return {
    observe() { counts.observeCount++ },
    dispatch() { counts.dispatchCount++ },
    verify() { counts.verifyCount++ },
    wait() { counts.waitCount++ },
    summary() {
      return {
        totalMs: Math.round(now() - start),
        ...counts,
      }
    },
  }
}
