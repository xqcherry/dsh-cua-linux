import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import x11 from 'x11'
import { apply } from '../index.js'
import * as x from '../lib/x11.js'

function setup(t, configure) {
  const connections = []
  t.mock.method(x11, 'createClient', callback => {
    const X = Object.assign(new EventEmitter(), {
      InternAtom(a, b, cb) { cb(null, 1) },
      GetGeometry(wid, cb) { cb(null, { width: 10, height: 10 }) },
      GetImage(...args) { args.at(-1)(null, { data: Buffer.alloc(args[4] * args[5] * 4) }) },
      GetProperty(...args) { args.at(-1)(null, {}) },
      QueryTree(root, cb) { cb(null, { children: [] }) },
      require(name, cb) { cb(Error('XTEST unavailable')) },
    })
    connections.push(X)
    configure(X, connections.length)
    callback(null, { client: X, screen: [{ root: 2, pixel_width: 10, pixel_height: 10 }] })
  })
  t.after(x.close)
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  return { tools, connections }
}

test('reads do not require XTEST and capture follows the current root geometry', async t => {
  let size = 10
  const { tools } = setup(t, X => {
    X.GetGeometry = (wid, cb) => cb(null, { width: size, height: size })
  })
  assert.equal((await tools.cua_linux_windows.execute({})).ok, true)
  assert.equal((await x.captureRaw()).width, 10)
  size = 5
  assert.equal((await x.captureRaw()).height, 5)
  assert.equal((await x.captureBox(null, { x: 0, y: 0, w: 10, h: 10 })).width, 5)
})

for (const failures of [1, 2]) {
  test('list retries a lost in-flight read only once: ' + failures + ' failure(s)', async t => {
    const { tools, connections } = setup(t, (X, number) => {
      if (number <= failures) X.GetProperty = () => queueMicrotask(() => X.emit('end'))
    })
    const out = await tools.cua_linux_windows.execute({})
    assert.equal(out.ok, failures === 1)
    assert.equal(connections.length, 2)
  })
}

test('lost connection during a key press never sends a release or replay to a new server', async t => {
  const events = []
  const { connections } = setup(t, X => {
    X.GetKeyboardMapping = (start, count, cb) => cb(null, [[97]])
    X.GetInputFocus = cb => cb(null, { focus: 42 })
    X.require = (name, cb) => cb(null, { FakeInput(type) {
      events.push(type)
      X.emit('end')
    } })
  })
  await assert.rejects(x.typeAscii('aa'), /dispatched 1\/2/)
  assert.equal(connections.length, 1)
  assert.deepEqual(events, [2])
  await x.connect()
  assert.equal(connections.length, 2)
})

test('a partly offscreen region is clipped, never shifted onto another area', async t => {
  setup(t, X => {
    X.TranslateCoordinates = (...args) => args.at(-1)(null, { destX: -3, destY: -2 })
  })
  const shot = await x.captureBox(44, { x: 1, y: 1, w: 5, h: 4 })
  assert.deepEqual(shot.box, { x: 3, y: 2, w: 3, h: 3 })
  await assert.rejects(x.captureBox(44, { x: 0, y: 0, w: 2, h: 2 }), /outside/)
})
