import { setTimeout as sleep } from 'node:timers/promises'
import { refusal } from './receipt.js'

// Read-only checks can time out even if an X reply never arrives. Never start
// another poll after cancellation, or let a late reply consume a snapshot.
export async function waitForState(read, { expected = true, timeoutMs = 5000 }, signal) {
  if (typeof expected !== 'boolean' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
    throw refusal('Expected a boolean and a timeout of 1–30000 ms.')
  }
  const timer = new AbortController()
  const stop = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal
  const handle = setTimeout(() => timer.abort(refusal('WAIT_TIMEOUT: state not confirmed. Observe again.')), timeoutMs)
  const { promise: interrupted, reject } = Promise.withResolvers()
  const abort = () => reject(stop.reason)
  stop.addEventListener('abort', abort, { once: true })
  try {
    for (;;) {
      stop.throwIfAborted()
      const actual = await Promise.race([read(stop), interrupted])
      stop.throwIfAborted()
      if (actual === expected) return
      await sleep(150, undefined, { signal: stop })
    }
  } catch (err) {
    stop.throwIfAborted()
    throw err
  } finally {
    clearTimeout(handle)
    stop.removeEventListener('abort', abort)
  }
}
