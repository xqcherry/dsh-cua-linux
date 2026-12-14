import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tryLock, withInput, monitor } from '../lib/arbiter.js'

const display = ':' + process.pid
const fake = idle => async () => ({ idle, signal: new AbortController().signal, arm() {}, close() {} })

test('same uid/display is locked across processes and screen suffixes', async () => {
  const release = await tryLock(display)
  try {
    const code = `import { tryLock } from './lib/arbiter.js'
      const unlock = await tryLock('${display}.1')
      if (unlock) { unlock(); process.exitCode = 1 }`
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code])
  } finally { release() }
  const next = await tryLock(display)
  next()
})

test('busy, unknown, missing and timed-out activity never dispatch input', async () => {
  for (const idle of [async () => 0, async () => NaN, async () => { throw Error() },
    () => new Promise(resolve => setTimeout(resolve, 50, 900))]) {
    await assert.rejects(withInput(null, fake(idle), assert.fail, { display, timeoutMs: 25 }), /USER_BUSY/)
  }
  await assert.rejects(withInput(null, fake(async () => 900), assert.fail, { display: '' }), /USER_BUSY/)
})

test('waits until idle, rechecks and releases the lock on error', async () => {
  const readings = [790, 820, 821]
  await assert.rejects(withInput(null, fake(async () => readings.shift()), () => {
    assert.equal(readings.length, 0)
    throw Error('action')
  }, { display }), /action/)
  const release = await tryLock(display)
  release()
})

test('cancellation interrupts lock wait without taking ownership', async () => {
  const release = await tryLock(display)
  try {
    const controller = new AbortController()
    setImmediate(() => controller.abort())
    await assert.rejects(withInput(controller.signal, fake(async () => 999), assert.fail, { display }), /abort/i)
    assert.equal(await tryLock(display), null)
  } finally { release() }
})

test('focus binding is covered by the same wait deadline', async () => {
  await assert.rejects(withInput(null, fake(async () => 999), assert.fail, {
    display, timeoutMs: 15, prepare: () => new Promise(resolve => setTimeout(resolve, 50)),
  }), /USER_BUSY/)
})

test('a physical source interrupts even if the event matches an expected synthetic key', async () => {
  const X = new EventEmitter()
  const replies = {
    require: { XISelectEvents() {} },
    XIQueryVersion: { majorVersion: 2, minorVersion: 2 },
    XIQueryDevice: ['keyboard', 'pointer'].map((kind, i) =>
      ({ name: 'Virtual core XTEST ' + kind, deviceId: i + 4, enabled: true })),
  }
  const watch = await monitor({ X, root: 1 }, async (_, method) => replies[method])
  try {
    watch.arm()
    watch.expect(2, 10)
    watch.expect(3, 10)
    X.emit('event', { name: 'XIRawKeyPress', sourceId: 4, detail: 10 })
    X.emit('event', { name: 'XIRawKeyRelease', sourceId: 4, detail: 10 })
    assert.equal(watch.signal.aborted, false)
    watch.expect(2, 10)
    X.emit('event', { name: 'XIRawKeyPress', sourceId: 7, detail: 10 })
    assert.match(watch.signal.reason.message, /USER_BUSY/)
  } finally { watch.close() }
  assert.equal(X.listenerCount('event'), 0)
})
