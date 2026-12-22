import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  bindingOf, chooseAction, countMatches, locateControl, matchesLocator, rebindControl,
} from '../lib/flow/controls.js'

function control(name, overrides = {}) {
  return {
    path: `/${name}`, pid: 77, name, role: 'text',
    parentId: null, editable: true, enabled: true, showing: true,
    checked: false, selected: false, focused: false, actions: [],
    ...overrides,
  }
}

const frame = control('Settings', {
  path: '/window', role: 'frame', editable: false, parentId: null, actions: [],
})

function withParent(child, parent = frame) {
  const controls = [{ ...parent, id: 1 }, { ...child, parentId: 1, id: 2 }]
  return controls
}

test('locateControl matches exact name and optional role and refuses ambiguity or truncation', () => {
  const controls = [
    { ...control('用户名'), id: 1 },
    { ...control('用户名', { path: '/other', role: 'label', editable: false }), id: 2 },
  ]
  assert.equal(locateControl(controls, { name: '用户名', role: 'text' }).id, 1)
  assert.throws(() => locateControl(controls, { name: '用户名' }), /AMBIGUOUS_CONTROL/)
  assert.throws(() => locateControl(controls, { name: '不存在' }), /TARGET_NOT_FOUND/)
  assert.throws(() => locateControl(controls, { name: '用户名', role: 'text' }, { truncated: true }), /STOPPED_TRUNCATED/)
  assert.equal(countMatches(controls, { name: '用户名' }), 2)
  assert.equal(matchesLocator(controls[0], { name: '用户名', role: 'text' }), true)
})

test('chooseAction picks a clear action and refuses an ambiguous one', () => {
  assert.equal(chooseAction(control('Save', { actions: ['click', 'press'] })), 'click')
  assert.equal(chooseAction(control('Auto', { actions: ['toggle', 'click'] }), { kind: 'toggle' }), 'toggle')
  assert.equal(chooseAction(control('Only', { actions: ['activate'] })), 'activate')
  assert.throws(() => chooseAction(control('None', { actions: [] })), /NO_ACTION/)
  assert.throws(() => chooseAction(control('Many', { actions: ['foo', 'bar'] })), /AMBIGUOUS_ACTION/)
})

test('rebindControl survives volatile state changes and parent index shifts', () => {
  const before = withParent(control('用户名', { path: '/form/name', role: 'text' }))
  const binding = bindingOf(before, before[1])

  const other = { ...control('Header', { path: '/header', role: 'label', editable: false }), id: 1 }
  const parentAfter = { ...frame, id: 2 }
  const childAfter = {
    ...before[1], id: 3, parentId: 2,
    checked: true, selected: true, focused: true, enabled: false, showing: false,
  }
  const after = [other, parentAfter, childAfter]
  assert.equal(rebindControl(after, binding).id, 3)
})

test('rebindControl stops on ambiguity, truncation, missing control and structural changes', () => {
  const before = withParent(control('用户名', { path: '/form/name', role: 'text' }))
  const binding = bindingOf(before, before[1])

  const duplicate = [
    ...before,
    { ...before[1], id: 3, path: '/form/name-2', parentId: 1 },
  ]
  assert.throws(() => rebindControl(duplicate, binding), /AMBIGUOUS_CONTROL/)
  assert.throws(() => rebindControl(before, binding, { truncated: true }), /STOPPED_TRUNCATED/)
  assert.throws(() => rebindControl([{ ...frame, id: 1 }], binding), /TARGET_NOT_FOUND/)

  assert.throws(
    () => rebindControl([{ ...frame, id: 1 }, { ...before[1], role: 'push button', parentId: 1, id: 2 }], binding),
    /CONTROL_CHANGED: .*role/,
  )
  assert.throws(
    () => rebindControl([{ ...frame, id: 1 }, { ...before[1], path: '/changed', parentId: 1, id: 2 }], binding),
    /CONTROL_CHANGED: .*path/,
  )
  assert.throws(
    () => rebindControl([{ ...frame, id: 1 }, { ...before[1], actions: ['click'], parentId: 1, id: 2 }], binding),
    /CONTROL_CHANGED: .*actions/,
  )
  assert.throws(
    () => rebindControl([{ ...frame, id: 1 }, { ...before[1], editable: false, parentId: 1, id: 2 }], binding),
    /CONTROL_CHANGED: .*editable/,
  )

  const otherParent = { ...control('Other', { path: '/other', role: 'frame', editable: false }), id: 1 }
  assert.throws(
    () => rebindControl([otherParent, { ...before[1], parentId: 1, id: 2 }], binding),
    /CONTROL_CHANGED: .*parent/,
  )
})
