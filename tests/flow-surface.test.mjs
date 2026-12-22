import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createSurface, RECENT_TTL_MS, SNAPSHOT_LIMIT, SNAPSHOT_TTL_MS,
} from '../lib/flow/surface.js'

function node(name, path = `/${name}`) {
  return {
    path, pid: 77, name, role: 'push button', enabled: true, showing: true,
    checked: false, selected: false, focused: false, editable: false, actions: ['click'],
  }
}

function setup(overrides = {}) {
  let clock = 1_000
  const window = { wid: 5, pid: 77, title: 'Settings', generation: 1 }
  const requests = []
  const state = { window, nodes: [node('Save'), node('Cancel')], requests, missing: false }
  const surface = createSurface({
    now: () => clock,
    getWindow: async () => state.missing ? { wid: 5, pid: 0, title: '' } : { ...state.window },
    requestAtspi: async (request) => {
      requests.push(request)
      return { nodes: state.nodes.map(entry => ({ ...entry })), scanned: state.nodes.length, truncated: false }
    },
    ...overrides,
  })
  return { surface, state, requests, advance: (ms) => { clock += ms } }
}

test('surface snapshots expire and are bound to the element index', async () => {
  const { surface, advance } = setup()
  const observed = await surface.observe({ wid: 5 })
  const args = { wid: 5, snapshot: observed.snapshot, element: 2 }
  assert.equal((await surface.resolve(args)).node.name, 'Cancel')
  advance(SNAPSHOT_TTL_MS)
  await assert.rejects(surface.resolve(args), /stale element/)
})

test('surface refuses a changed window and a superseded snapshot', async () => {
  const { surface, state } = setup()
  const first = await surface.observe({ wid: 5 })
  const second = await surface.observe({ wid: 5 })
  await assert.rejects(
    surface.resolve({ wid: 5, snapshot: first.snapshot, element: 1 }),
    /stale element/,
  )
  state.window.generation++
  await assert.rejects(
    surface.resolve({ wid: 5, snapshot: second.snapshot, element: 1 }),
    /window changed/,
  )
})

test('surface reports a missing window identity and caps stored snapshots', async () => {
  const { surface, state } = setup()
  state.missing = true
  assert.deepEqual(await surface.observe({ wid: 5 }), { missingIdentity: true })
  state.missing = false
  for (let wid = 100; wid < 100 + SNAPSHOT_LIMIT + 1; wid++) {
    await surface.observe({ wid })
  }
  assert.equal(surface.size(), SNAPSHOT_LIMIT)
  assert.equal(surface.snapshot(100), undefined)
  assert.ok(surface.snapshot(100 + SNAPSHOT_LIMIT))
})

test('surface forwards observation filters and keeps query metadata for refresh', async () => {
  const { surface, requests } = setup()
  const observed = await surface.observe({
    wid: 5, limit: 0, name: 'save', role: 'push button', interactive: true, textLimit: 12,
  })
  assert.equal(requests[0].limit, 1)
  assert.equal(requests[0].name, 'save')
  assert.equal(requests[0].role, 'push button')
  assert.equal(requests[0].interactive, true)
  assert.equal(requests[0].textLimit, 12)
  assert.equal(surface.snapshot(5).limit, 1)
  assert.deepEqual(surface.snapshot(5).query, { name: 'save', role: 'push button', interactive: true })
  assert.ok(observed.snapshot)
})

test('recent workflow observations are reused once and invalidated on input, cancel and expiry', async () => {
  const { surface, state, requests, advance } = setup()
  const first = await surface.observe({ wid: 5, reuseRecent: true, includeIdentity: true })
  assert.equal(requests.length, 1)
  assert.equal(first.controls[0].path, '/Save')
  const second = await surface.observe({ wid: 5, reuseRecent: true, includeIdentity: true })
  assert.equal(requests.length, 1)
  assert.equal(second.snapshot, first.snapshot)

  const third = await surface.observe({ wid: 5, reuseRecent: true, includeIdentity: true })
  assert.equal(requests.length, 2)
  assert.notEqual(third.snapshot, second.snapshot)

  surface.forget(5)
  await surface.observe({ wid: 5, reuseRecent: true, includeIdentity: true })
  assert.equal(requests.length, 3)

  surface.forget(5)
  await surface.observe({ wid: 5, reuseRecent: true, includeIdentity: true })
  assert.equal(requests.length, 4)

  advance(RECENT_TTL_MS)
  await surface.observe({ wid: 5, reuseRecent: true, includeIdentity: true })
  assert.equal(requests.length, 5)

  const beforeCancel = requests.length
  const controller = new AbortController()
  controller.abort()
  await surface.observe({ wid: 5, reuseRecent: true, includeIdentity: true }, controller.signal)
  assert.equal(requests.length, beforeCancel + 1)

  state.window.generation++
  await surface.observe({ wid: 5, reuseRecent: true, includeIdentity: true })
  assert.equal(requests.length, beforeCancel + 2)
})
