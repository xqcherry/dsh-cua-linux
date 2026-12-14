import { receiptOf } from '../lib/receipt.js'
import { apply } from '../index.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import x11 from 'x11'
import * as x from '../lib/x11.js'

function setup(t, onEvent = () => {}) {
  const events = []
  const controller = new AbortController()
  const state = { focus: 42, events, controller, signal: controller.signal }
  const X = {
    on() {}, off() {},
    require(name, cb) {
      if (name === 'screen-saver') return cb(null, { QueryInfo: (_, done) => done(null, { idle: 900 }) })
      if (name === 'xinput') return cb(null, {
        XIQueryVersion: (a, b, done) => done(null, { majorVersion: 2, minorVersion: 2 }),
        XIQueryDevice: (_, done) => done(null, ['keyboard', 'pointer'].map((kind, i) =>
          ({ name: 'Virtual core XTEST ' + kind, deviceId: i + 4, enabled: true }))),
        XISelectEvents() {},
      })
      cb(null, { FakeInput(type, detail) {
        events.push([type, detail])
        onEvent(state, type, detail)
      } })
    },
    InternAtom(a, b, cb) { cb(null, 1) },
    GetGeometry(wid, cb) { cb(null, { width: 1, height: 1 }) },
    GetImage(...args) { args.at(-1)(null, { data: Buffer.alloc(4) }) },
    GetInputFocus(cb) { cb(null, { focus: state.focus }) },
    GetKeyboardMapping(a, b, cb) { cb(null, [[97, 65], [98], [0xffe1], [0xffe3]]) },
    TranslateCoordinates(...args) { args.at(-1)(null, { destX: 10, destY: 20 }) },
    QueryPointer(win, cb) { cb(null, { rootX: 10, rootY: 20, child: 42 }) },
  }
  t.mock.method(x11, 'createClient', cb => cb(null, { client: X, screen: [{ root: 2, pixel_width: 1, pixel_height: 1 }] }))
  t.after(x.close)
  return state
}

test('type preflights every character before the first key', async t => {
  const { events } = setup(t)
  await assert.rejects(x.typeAscii('abz'))
  assert.deepEqual(events, [])
})

for (const reason of ['cancel', 'focus']) {
  test('implicit focus: stop after one dispatched character on ' + reason, async t => {
    const { events, signal } = setup(t, (s, type) => {
      if (type !== 2) return
      if (reason === 'cancel') s.controller.abort()
      else s.focus++
    })
    await assert.rejects(x.typeAscii('ab', undefined, signal), /1\/2/)
    assert.deepEqual(events, [[2, 8], [3, 8]])
  })
}

test('cancel after Shift down releases Shift without pressing base key', async t => {
  const { signal, events } = setup(t, s => s.controller.abort())
  await assert.rejects(x.typeAscii('A', undefined, signal), /0\/1/)
  assert.deepEqual(events, [[2, 10], [3, 10]])
})

test('combination releases all keys in reverse order', async t => {
  const { events } = setup(t)
  await x.pressKey('ctrl+A')
  assert.deepEqual(events, [[2, 11], [2, 10], [2, 8], [3, 8], [3, 10], [3, 11]])
})

for (const [action, button] of [['click', 1], ['scroll', 5]]) {
  test(action + ' releases on cancellation and skips repeats', async t => {
    const { signal, events } = setup(t, (s, type) => { if (type === 4) s.controller.abort() })
    await assert.rejects(x[action](42, 10, 20, { signal, count: 3, notches: 3 }), /1\/3/)
    assert.deepEqual(events, [[6, 0], [4, button], [5, button]])
  })
}

test('registered type forwards cancellation through queue and reports partial dispatch', async t => {
  const { events, signal } = setup(t, (s, type) => { if (type === 2) s.controller.abort() })
  const display = process.env.DISPLAY
  process.env.DISPLAY = ':' + process.pid
  t.after(() => { if (display === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = display })
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  const out = await tools.cua_linux_type.execute({ text: 'ab' }, { signal })
  assert.equal(out.ok, false)
  assert.deepEqual(receiptOf(out), { status: 'partial', dispatched: true, verified: null })
  assert.match(out.result, /CANCELLED; dispatched 1\/2/)
  assert.deepEqual(events, [[2, 8], [3, 8]])
})
