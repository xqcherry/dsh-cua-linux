import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import { refusal } from './receipt.js'

const current = new AsyncLocalStorage()
const events = ['RawKeyPress', 'RawKeyRelease', 'RawButtonPress', 'RawButtonRelease', 'RawMotion']
const busy = () => refusal('USER_BUSY: desktop input is active or unavailable. Observe before retrying.')

// Linux abstract sockets have no stale files and are released even on process exit.
export async function tryLock(display) {
  const local = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display)
  if (!local) throw busy()
  const path = `\0dsh-cua:${process.getuid()}:${Number(local[1])}`
  const server = createServer(socket => socket.destroy())
  return new Promise((resolve, reject) => {
    server.once('error', err => err.code === 'EADDRINUSE' ? resolve(null) : reject(busy()))
    server.listen({ path, exclusive: true }, () => resolve(() => server.close()))
  })
}

export function expectInput(type, detail) {
  current.getStore()?.expect(type, detail)
}

export async function monitor({ X, root }, call, waiting) {
  const saver = await call(X, 'require', 'screen-saver')
  const xi = await call(X, 'require', 'xinput')
  const version = await call(xi, 'XIQueryVersion', 2, 2)
  if (version.majorVersion !== 2 || version.minorVersion < 1) throw busy()
  const devices = await call(xi, 'XIQueryDevice', 0)
  const source = kind => devices.find(d => d.enabled && d.name === 'Virtual core XTEST ' + kind)?.deviceId
  const keyboard = source('keyboard')
  const pointer = source('pointer')
  if (!keyboard || !pointer) throw busy()

  const takeover = new AbortController()
  let armed = false
  let failed = false
  // XI events can arrive in a batch after multiple XTEST writes.
  const pending = []
  const stop = () => takeover.abort(refusal('USER_BUSY: another input interrupted this action.'))
  const error = () => { failed = true; stop() }
  const event = e => {
    if (!armed || !e.name?.startsWith('XIRaw')) return
    const expected = pending[0]
    if (expected && expected.name === e.name && expected.source === e.sourceId &&
        (e.name === 'XIRawMotion' || e.detail === expected.detail)) {
      pending.shift()
    } else stop()
  }
  const mask = version.minorVersion >= 2 ? [...events, 'RawTouchBegin', 'RawTouchUpdate', 'RawTouchEnd'] : events
  waiting?.throwIfAborted()
  xi.XISelectEvents(root, { deviceId: 1, mask })
  X.on('event', event)
  X.on('error', error)
  X.on('end', error)
  return {
    signal: takeover.signal,
    async idle() {
      const info = await call(saver, 'QueryInfo', root)
      if (failed || !Number.isFinite(info.idle) || info.state === 1 || info.state === 2) throw busy()
      return info.idle
    },
    arm() { armed = true },
    expect(type, detail) {
      pending.push({ name: 'XI' + events[type - 2], source: type <= 3 ? keyboard : pointer, detail })
    },
    close() {
      X.off('event', event)
      X.off('error', error)
      X.off('end', error)
      xi.XISelectEvents(root, { deviceId: 1, mask: [] })
    },
  }
}

export async function withInput(signal, observe, action, {
  display = process.env.DISPLAY, timeoutMs = 10000, idleMs = 800, prepare,
} = {}) {
  signal?.throwIfAborted()
  const deadline = AbortSignal.timeout(timeoutMs)
  const waiting = signal ? AbortSignal.any([signal, deadline]) : deadline
  let unlock, watch, prepared
  const expired = () => { throw signal?.reason ?? busy() }
  const bound = async promise => {
    const { promise: interrupted, reject } = Promise.withResolvers()
    const abort = () => reject(waiting.reason)
    waiting.throwIfAborted()
    waiting.addEventListener('abort', abort, { once: true })
    try { return await Promise.race([promise, interrupted]) }
    finally { waiting.removeEventListener('abort', abort) }
  }
  try {
    try {
      if (!display) throw busy()
      if (prepare) prepared = await bound(prepare())
      while (!(unlock = await tryLock(display))) await sleep(50, undefined, { signal: waiting })
      waiting.throwIfAborted()
      const starting = observe(waiting)
      try { watch = await bound(starting) }
      catch (err) { starting.then(w => w.close(), () => {}); throw err }
      for (;;) {
        const idle = await bound(watch.idle())
        if (!Number.isFinite(idle)) throw busy()
        if (idle >= idleMs) break
        await sleep(Math.min(100, idleMs - idle), undefined, { signal: waiting })
      }
      watch.arm()
      // A round trip drains XI events queued between idle sampling and arming.
      if (await bound(watch.idle()) < idleMs || waiting.aborted) expired()
    } catch (err) {
      if (err?.refused) throw err
      expired()
    }
    const active = signal ? AbortSignal.any([signal, watch.signal]) : watch.signal
    active.throwIfAborted()
    return await current.run(watch, action, active, prepared)
  } finally {
    try { watch?.close() } finally { unlock?.() }
  }
}
