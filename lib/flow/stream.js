import { refusal } from '../receipt.js'

export const MAX_STREAM_STEPS = 12
export const DEFAULT_STREAM_TIMEOUT_MS = 30_000
const CONTINUE_STATUSES = new Set(['verified', 'dispatched', 'skipped'])

function openIterator(source) {
  if (source && typeof source[Symbol.asyncIterator] === 'function') {
    const iterator = source[Symbol.asyncIterator]()
    return {
      next: () => Promise.resolve(iterator.next()),
      close: typeof iterator.return === 'function' ? () => Promise.resolve(iterator.return()) : null,
    }
  }
  if (source && typeof source[Symbol.iterator] === 'function') {
    const iterator = source[Symbol.iterator]()
    return {
      next: () => Promise.resolve(iterator.next()),
      close: typeof iterator.return === 'function' ? () => Promise.resolve(iterator.return()) : null,
    }
  }
  return null
}

function abortReason(signal) {
  return signal?.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
}

function nextWithAbort(iterator, signal) {
  signal.throwIfAborted()
  const pending = iterator.next()
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(pending).then(
      value => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

function reasonOf(error) {
  const text = String(error?.message || error || 'Stream failed.')
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

// Consume a host-provided stream of complete structured steps, one at a time.
// No string is ever evaluated; every item is validated before execution, and a
// stop/cancel/failure closes the source without consuming later commands.
export async function consumeStepStream(source, options = {}) {
  const {
    validateStep, executeStep, signal = null, timeoutMs = DEFAULT_STREAM_TIMEOUT_MS,
    maxSteps = MAX_STREAM_STEPS, shouldStop = null, requireVerified = false, onResult = null,
  } = options
  if (typeof validateStep !== 'function' || typeof executeStep !== 'function') {
    throw refusal('consumeStepStream requires validateStep and executeStep callbacks.')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > DEFAULT_STREAM_TIMEOUT_MS) {
    throw refusal(`timeoutMs must be between 1 and ${DEFAULT_STREAM_TIMEOUT_MS}.`)
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_STREAM_STEPS) {
    throw refusal(`maxSteps must be between 1 and ${MAX_STREAM_STEPS}.`)
  }
  const iterator = openIterator(source)
  if (!iterator) {
    throw refusal('A step stream must be an Iterable or AsyncIterable of complete structured steps.')
  }

  const deadline = new AbortController()
  const timer = setTimeout(() => {
    deadline.abort(refusal(`FLOW_TIMEOUT: step stream timed out after ${timeoutMs} ms.`))
  }, timeoutMs)
  // A stalled producer may leave this deadline as the only active handle.
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  const results = []
  const summary = {
    status: 'completed',
    completed: 0,
    verified: 0,
    dispatched: 0,
    results,
    failedStep: null,
    reason: null,
  }
  let closed = false
  function closeSource() {
    if (closed) return
    closed = true
    if (!iterator.close) return
    try {
      Promise.resolve(iterator.close()).catch(() => {})
    } catch {
      // The consumer already stopped; closing is best effort.
    }
  }
  const abortedStatus = () => {
    if (signal?.aborted) return 'cancelled'
    if (deadline.signal.aborted) return 'timeout'
    return null
  }
  const stop = (status, reason, failedStep = null) => {
    summary.status = status
    summary.reason = reason
    summary.failedStep = failedStep
    return summary
  }

  try {
    for (;;) {
      combined.throwIfAborted()
      let next
      try {
        next = await nextWithAbort(iterator, combined)
      } catch (error) {
        const status = abortedStatus()
        if (status) return stop(status, reasonOf(error))
        return stop('failed', reasonOf(error))
      }
      if (next.done) break

      const raw = next.value
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return stop('invalid', 'Each stream item must be one complete structured step object.')
      }
      if (results.length >= maxSteps) {
        return stop('stopped', `STREAM_LIMIT: more than ${maxSteps} steps.`)
      }

      let step
      try {
        step = await validateStep(raw)
      } catch (error) {
        const status = abortedStatus()
        if (status) return stop(status, reasonOf(error))
        return stop(error?.refused ? 'refused' : 'invalid', reasonOf(error))
      }
      if (!step || typeof step !== 'object' || Array.isArray(step)) {
        return stop('invalid', 'validateStep must return a structured step object.')
      }

      combined.throwIfAborted()
      let result
      try {
        result = await executeStep(step, {
          index: results.length + 1,
          signal: combined,
          results: Object.freeze([...results]),
        })
      } catch (error) {
        const status = abortedStatus()
        const index = results.length + 1
        if (status) return stop(status, reasonOf(error), { index, reason: reasonOf(error) })
        return stop('failed', reasonOf(error), { index, reason: reasonOf(error) })
      }

      results.push(result)
      const stepStatus = result && typeof result === 'object' ? result.status : 'unknown'
      if (stepStatus === 'verified' || result?.verified === true) summary.verified++
      if (result?.dispatched === true || stepStatus === 'dispatched') summary.dispatched++

      if (onResult) {
        let keep
        try {
          keep = await onResult(result, {
            index: results.length, step, results: Object.freeze([...results]),
          })
        } catch (error) {
          return stop('failed', reasonOf(error), { index: results.length, reason: reasonOf(error) })
        }
        if (keep === false) {
          return stop('stopped', 'STOPPED_BY_CONSUMER: onResult returned false.')
        }
      }

      const acceptable = typeof stepStatus === 'string' && CONTINUE_STATUSES.has(stepStatus) &&
        result?.verified !== false && result?.stop !== true
      if (!acceptable || (requireVerified && result?.verified !== true)) {
        const status = result?.status === 'refused' ? 'refused'
          : result?.status === 'cancelled' ? 'cancelled'
            : result?.status === 'timeout' ? 'timeout' : 'failed'
        const reason = String(result?.reason || `Step ${results.length} status ${stepStatus}.`).slice(0, 500)
        return stop(status, reason, { index: results.length, status: stepStatus, reason })
      }
      summary.completed++

      if (shouldStop) {
        let stopNow
        try {
          stopNow = await shouldStop(result, {
            index: results.length, step, results: Object.freeze([...results]),
          })
        } catch (error) {
          return stop('failed', reasonOf(error), { index: results.length, reason: reasonOf(error) })
        }
        if (stopNow) return stop('stopped', 'STOPPED: task condition met.')
      }
    }
    summary.status = 'completed'
    return summary
  } catch (error) {
    const status = abortedStatus()
    return stop(status || 'failed', reasonOf(error))
  } finally {
    clearTimeout(timer)
    closeSource()
  }
}
