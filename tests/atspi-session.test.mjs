import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createAtspiSession, requestAtspi, withAtspiSession,
} from '../lib/atspi.js'
import { guard, receiptOf } from '../lib/receipt.js'

const fixture = fileURLToPath(new URL('./fixtures/fake-atspi-server.mjs', import.meta.url))

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cua-atspi-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function options(dir, extra = []) {
  return {
    command: process.execPath,
    args: [fixture, '--spawn-log', join(dir, 'spawns.log'), ...extra],
    timeoutMs: 500,
  }
}

function spawnCount(dir) {
  const file = join(dir, 'spawns.log')
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0
}

test('one helper process serves multiple sequential requests', async t => {
  const dir = tempDir(t)
  const session = createAtspiSession(options(dir))
  t.after(() => session.close())
  const first = await session.request({ operation: 'observe', wid: 1 })
  const second = await session.request({ operation: 'state', wid: 1 })
  assert.equal(first.pid, second.pid)
  assert.equal(first.mode, 'echo')
  assert.deepEqual(second.echo, { operation: 'state', wid: 1 })
  assert.equal(spawnCount(dir), 1)
})

test('a disconnected helper retries a read once but never retries a write', async t => {
  {
    const dir = tempDir(t)
    const marker = join(dir, 'failed')
    const session = createAtspiSession(options(dir, ['--fail-first', marker]))
    t.after(() => session.close())
    const result = await session.request({ operation: 'observe', wid: 5 })
    assert.equal(result.mode, 'echo')
    assert.equal(result.echo.operation, 'observe')
    assert.equal(spawnCount(dir), 2)
  }
  {
    const dir = tempDir(t)
    const marker = join(dir, 'failed')
    const session = createAtspiSession(options(dir, ['--fail-first', marker]))
    t.after(() => session.close())
    const out = await guard(async () => session.request({ operation: 'action', action: 'click' }))({}, {})
    assert.equal(out.ok, false)
    assert.match(out.result, /Dispatch unknown/)
    assert.equal(receiptOf(out).dispatched, null)
    assert.equal(spawnCount(dir), 1)
  }
})

test('a timed-out write is marked dispatch-unknown and is not replayed', async t => {
  const dir = tempDir(t)
  const session = createAtspiSession({
    ...options(dir, ['--mode=hang-write']),
    timeoutMs: 60,
  })
  t.after(() => session.close())
  const out = await guard(async () => session.request({ operation: 'set_text', text: 'x' }))({}, {})
  assert.equal(out.ok, false)
  assert.match(out.result, /Dispatch unknown/)
  assert.equal(receiptOf(out).dispatched, null)
  assert.equal(spawnCount(dir), 1)
})

test('pre-aborted requests do not spawn and helper errors keep their class', async t => {
  {
    const dir = tempDir(t)
    const session = createAtspiSession(options(dir))
    t.after(() => session.close())
    const controller = new AbortController()
    controller.abort(new Error('cancelled before send'))
    await assert.rejects(session.request({ operation: 'action' }, controller.signal), /cancelled before send/)
    assert.equal(spawnCount(dir), 0)
  }
  {
    const dir = tempDir(t)
    const session = createAtspiSession(options(dir, ['--mode=error']))
    t.after(() => session.close())
    await assert.rejects(session.request({ operation: 'observe' }), error => {
      assert.equal(error.refused, true)
      assert.match(error.message, /helper boom/)
      return true
    })
  }
})

test('withAtspiSession binds requestAtspi to one process and closes it', async t => {
  const dir = tempDir(t)
  const opts = options(dir)
  const [first, second] = await withAtspiSession(async () => {
    const a = await requestAtspi({ operation: 'observe', wid: 7 })
    const b = await requestAtspi({ operation: 'state', wid: 7 })
    return [a, b]
  }, opts)
  assert.equal(first.pid, second.pid)
  assert.equal(spawnCount(dir), 1)
  const [third] = await withAtspiSession(async () => [await requestAtspi({ operation: 'observe' })], opts)
  assert.notEqual(third.pid, first.pid)
  assert.equal(spawnCount(dir), 2)
})

test('a missing helper command reports the Python dependency without retrying', async () => {
  const session = createAtspiSession({
    command: '/nonexistent/python3',
    args: [],
    timeoutMs: 500,
  })
  try {
    await assert.rejects(session.request({ operation: 'observe' }), /requires system Python 3/)
  } finally {
    session.close()
  }
})
