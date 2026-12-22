import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dispatched, markDispatch, mismatch, refusal, verified } from './receipt.js'

const helper = fileURLToPath(new URL('./atspi.py', import.meta.url))
const sessions = new AsyncLocalStorage()

const ATSPI_ERROR = 'AT-SPI request failed or timed out. Observe the window before retrying.'
const MISSING_PYTHON = 'AT-SPI requires system Python 3 and its GObject bindings.'
const READ_ONLY_OPERATIONS = new Set(['observe', 'state'])
export const atspiMetrics = { starts: 0, requests: 0 }

function isWrite(request) {
  return !READ_ONLY_OPERATIONS.has(request?.operation)
}

function abortReason(signal) {
  return signal?.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
}

function singleShotRequest(request, signal) {
  const write = isWrite(request)
  atspiMetrics.starts++
  atspiMetrics.requests++
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', [helper], {
      timeout: 6000, maxBuffer: 1024 * 1024, signal,
    }, (error, stdout) => {
      if (error) {
        if (write && child.pid) markDispatch('unknown')
        reject(new Error(error.code === 'ENOENT' ? MISSING_PYTHON : ATSPI_ERROR))
        return
      }
      try {
        const result = JSON.parse(stdout)
        if (result.error) throw result.refused ? refusal(result.error) : new Error(result.error)
        resolve(result)
      } catch (error) {
        if (error instanceof SyntaxError && write) markDispatch('unknown')
        reject(error)
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(request))
  })
}

// Long-lived helper for one workflow: requests are line-delimited JSON with an
// id. Reads may be retried once after a process disconnect; writes are never
// retried and become dispatch-unknown instead.
export function createAtspiSession({
  command = '/usr/bin/python3',
  args = [helper, '--persistent'],
  timeoutMs = 6000,
  spawnProcess = spawn,
} = {}) {
  let child = null
  let closed = false
  let nextId = 1
  let buffer = ''
  const pending = new Map()
  const retired = new WeakSet()

  function clearEntry(entry) {
    clearTimeout(entry.timer)
    if (entry.signal && entry.abortHandler) {
      entry.signal.removeEventListener('abort', entry.abortHandler)
    }
    entry.timer = null
    entry.abortHandler = null
  }

  function stopChild(proc) {
    if (!proc) return
    try { proc.stdin.end() } catch { /* ignore */ }
    try { proc.kill() } catch { /* ignore */ }
  }

  function resetProcess(proc, error, { retryReads = true, missing = false, noUnknown = false } = {}) {
    if (retired.has(proc)) return
    retired.add(proc)
    if (child === proc) child = null
    buffer = ''
    stopChild(proc)
    const generic = error?.code === 'ENOENT' || missing
      ? new Error(MISSING_PYTHON)
      : error instanceof Error && error.message && error.message !== ATSPI_ERROR
        ? new Error(error.message)
        : new Error(ATSPI_ERROR)
    for (const entry of [...pending.values()]) {
      if (entry.proc !== proc) continue
      clearEntry(entry)
      pending.delete(entry.id)
      if (missing || error?.code === 'ENOENT' || noUnknown) {
        entry.reject(generic)
        continue
      }
      if (entry.write) {
        markDispatch('unknown')
        entry.reject(generic)
        continue
      }
      if (retryReads && entry.attempts < 1 && !entry.signal?.aborted && !closed) {
        sendRequest(entry.request, entry.signal, entry.resolve, entry.reject, entry.attempts + 1)
        continue
      }
      entry.reject(generic)
    }
  }

  function onLine(proc, line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      resetProcess(proc, new Error(ATSPI_ERROR), { retryReads: true })
      return
    }
    if (message?.id === undefined || message?.id === null) {
      const startup = typeof message?.error === 'string' ? new Error(message.error) : new Error(ATSPI_ERROR)
      resetProcess(proc, startup, { retryReads: false, noUnknown: true })
      return
    }
    const entry = pending.get(message.id)
    if (!entry || entry.proc !== proc) return
    clearEntry(entry)
    pending.delete(entry.id)
    if (message.error !== undefined) {
      entry.reject(message.refused ? refusal(message.error) : new Error(message.error))
      return
    }
    const result = message.response
    if (result && result.error) {
      entry.reject(result.refused ? refusal(result.error) : new Error(result.error))
      return
    }
    entry.resolve(result)
  }

  function sendRequest(request, signal, resolve, reject, attempts = 0) {
    if (closed) {
      reject(new Error('AT-SPI session is closed.'))
      return
    }
    if (signal?.aborted) {
      reject(abortReason(signal))
      return
    }
    if (!child) {
      atspiMetrics.starts++
      const proc = spawnProcess(command, args, { stdio: ['pipe', 'pipe', 'ignore'] })
      child = proc
      buffer = ''
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', chunk => {
        if (proc !== child) return
        buffer += chunk
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          if (line.trim()) onLine(proc, line)
        }
      })
      proc.stdin.on('error', error => {
        if (proc === child) resetProcess(proc, error, { retryReads: error.code !== 'ENOENT', missing: error.code === 'ENOENT' })
      })
      proc.on('error', error => {
        if (proc === child) resetProcess(proc, error, { retryReads: error.code !== 'ENOENT', missing: error.code === 'ENOENT' })
      })
      proc.on('exit', () => {
        if (proc === child) resetProcess(proc, null, { retryReads: true })
      })
    }
    const proc = child
    const id = nextId++
    const write = isWrite(request)
    const entry = {
      id, request, write, signal, resolve, reject, proc, attempts,
      sent: false, timer: null, abortHandler: null,
    }
    pending.set(id, entry)
    entry.timer = setTimeout(() => {
      if (!pending.has(id)) return
      clearEntry(entry)
      pending.delete(id)
      if (write) markDispatch('unknown')
      reject(new Error(ATSPI_ERROR))
      resetProcess(proc, new Error(ATSPI_ERROR), { retryReads: false })
    }, timeoutMs)
    entry.timer.unref?.()
    if (signal) {
      entry.abortHandler = () => {
        if (!pending.has(id)) return
        clearEntry(entry)
        pending.delete(id)
        if (write && entry.sent) markDispatch('unknown')
        reject(abortReason(signal))
        resetProcess(proc, abortReason(signal), { retryReads: false })
      }
      signal.addEventListener('abort', entry.abortHandler, { once: true })
    }
    try {
      proc.stdin.write(JSON.stringify({ id, request }) + '\n')
      entry.sent = true
    } catch (error) {
      if (!pending.has(id)) return
      clearEntry(entry)
      pending.delete(id)
      if (write) markDispatch('unknown')
      reject(new Error(ATSPI_ERROR))
      resetProcess(proc, error, { retryReads: true })
    }
  }

  function request(request, signal) {
    atspiMetrics.requests++
    return new Promise((resolve, reject) => sendRequest(request, signal, resolve, reject, 0))
  }

  function close() {
    if (closed) return
    closed = true
    const proc = child
    child = null
    for (const entry of pending.values()) {
      clearEntry(entry)
      if (entry.write) markDispatch('unknown')
      entry.reject(new Error('AT-SPI session closed.'))
    }
    pending.clear()
    stopChild(proc)
  }

  return { request, close }
}

export function requestAtspi(request, signal) {
  const session = sessions.getStore()
  return session ? session.request(request, signal) : singleShotRequest(request, signal)
}

export async function withAtspiSession(fn, options = {}) {
  const current = sessions.getStore()
  if (current) return fn(current)
  const session = createAtspiSession(options)
  try {
    return await sessions.run(session, () => fn(session))
  } finally {
    session.close()
  }
}

export function elementReceipt(result, args) {
  if (result.dispatched !== true) {
    markDispatch('unknown')
    throw new Error('No AT-SPI acknowledgement.')
  }
  if (result.rejected) return mismatch('Application rejected the request.')
  if (args.text === undefined && !args.expectState) return dispatched('Action sent.')
  const subject = args.text === undefined ? 'Control state' : 'Text'
  if (result.verified === true) return verified(`${subject} read-back matches.`)
  if (result.verified === false) return mismatch(`${subject} read-back mismatch.`)
  return dispatched(`${subject} read-back unavailable.`, false)
}
