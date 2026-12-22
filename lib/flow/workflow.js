import { refusal } from '../receipt.js'

export const MAX_STEPS = 12
export const DEFAULT_TIMEOUT_MS = 30_000
export const CONTROL_CONDITIONS = ['enabled', 'showing', 'checked', 'selected', 'focused', 'editable']
export const EXPECT_STATES = ['checked', 'selected', 'focused']
const ACTIONS = ['observe', 'act', 'apply', 'watch']
const MODES = ['preview', 'execute']
const STEP_OPS = ['click', 'set_text', 'wait', 'state']

const COMMON_KEYS = ['op', 'wid', 'mode', 'timeoutMs', 'limit']
const OP_KEYS = {
  observe: ['name', 'role', 'interactive', 'textLimit'],
  act: ['steps'],
  apply: ['fields', 'enable', 'submit', 'until'],
  watch: ['until', 'role', 'condition', 'expected'],
}
const STEP_KEYS = ['op', 'name', 'role', 'action', 'text', 'expectState', 'condition', 'expected', 'timeoutMs']

function rejectUnknown(object, allowed, context) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw refusal(`${context}: unsupported field "${key}".`)
  }
}

function targetName(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw refusal(`${label} must be a non-empty control name.`)
  }
  return value
}

function optionalRole(value, label) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw refusal(`${label} must be a non-empty role name when provided.`)
  }
  return value
}

function inputText(value, label) {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw refusal(`${label} must be a string without NUL characters.`)
  }
  return value
}

function integerInRange(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw refusal(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function compileStep(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw refusal(`Step ${index}: expected an object.`)
  }
  rejectUnknown(raw, STEP_KEYS, `Step ${index}`)
  if (!STEP_OPS.includes(raw.op)) {
    throw refusal(`Step ${index}: op must be click, set_text, wait or state.`)
  }
  const step = { op: raw.op, name: targetName(raw.name, `Step ${index} name`) }
  if (raw.role !== undefined) step.role = optionalRole(raw.role, `Step ${index} role`)

  if (raw.op === 'click') {
    if (raw.action !== undefined) {
      if (typeof raw.action !== 'string' || !raw.action.trim() || raw.action.includes('\0')) {
        throw refusal(`Step ${index}: action must be a non-empty AT-SPI action name.`)
      }
      step.action = raw.action
    }
    if (raw.expectState !== undefined) {
      if (!EXPECT_STATES.includes(raw.expectState)) {
        throw refusal(`Step ${index}: expectState must be checked, selected or focused.`)
      }
      step.expectState = raw.expectState
    }
    for (const key of ['text', 'condition', 'expected', 'timeoutMs']) {
      if (raw[key] !== undefined) throw refusal(`Step ${index}: "${key}" is not valid for click.`)
    }
  } else if (raw.op === 'set_text') {
    if (raw.text === undefined) throw refusal(`Step ${index}: set_text requires text.`)
    step.text = inputText(raw.text, `Step ${index} text`)
    for (const key of ['action', 'expectState', 'condition', 'expected', 'timeoutMs']) {
      if (raw[key] !== undefined) throw refusal(`Step ${index}: "${key}" is not valid for set_text.`)
    }
  } else {
    if (!CONTROL_CONDITIONS.includes(raw.condition)) {
      throw refusal(`Step ${index}: condition must be one of ${CONTROL_CONDITIONS.join(', ')}.`)
    }
    step.condition = raw.condition
    if (raw.expected !== undefined && typeof raw.expected !== 'boolean') {
      throw refusal(`Step ${index}: expected must be a boolean.`)
    }
    step.expected = raw.expected ?? true
    if (raw.op === 'wait') {
      if (raw.timeoutMs !== undefined) {
        step.timeoutMs = integerInRange(raw.timeoutMs, 1, 30_000, `Step ${index} timeoutMs`)
      }
    } else {
      for (const key of ['action', 'text', 'expectState', 'timeoutMs']) {
        if (raw[key] !== undefined) throw refusal(`Step ${index}: "${key}" is not valid for state.`)
      }
    }
  }
  return step
}

export function compileWorkflow(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw refusal('Provide a structured workflow object.')
  }
  if (!ACTIONS.includes(args.op)) {
    throw refusal('op must be observe, act, apply or watch.')
  }
  const allowed = [...COMMON_KEYS, ...OP_KEYS[args.op]]
  rejectUnknown(args, allowed, `op ${args.op}`)
  if (!Number.isInteger(args.wid) || args.wid <= 1) {
    throw refusal('wid must be a valid X11 window id.')
  }
  const mode = args.mode ?? 'preview'
  if (!MODES.includes(mode)) throw refusal('mode must be preview or execute.')
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS
  integerInRange(timeoutMs, 1, 30_000, 'timeoutMs')

  const plan = { op: args.op, wid: args.wid, mode, timeoutMs }
  const limit = args.limit ?? (args.op === 'observe' ? 120 : 500)
  plan.limit = integerInRange(limit, 1, 500, 'limit')

  if (args.op === 'observe') {
    if (args.name !== undefined && (typeof args.name !== 'string' || args.name.includes('\0'))) {
      throw refusal('name must be a string without NUL characters.')
    }
    if (args.role !== undefined && (typeof args.role !== 'string' || args.role.includes('\0'))) {
      throw refusal('role must be a string without NUL characters.')
    }
    if (args.interactive !== undefined && typeof args.interactive !== 'boolean') {
      throw refusal('interactive must be a boolean.')
    }
    const textLimit = args.textLimit ?? 0
    integerInRange(textLimit, 0, 512, 'textLimit')
    plan.observe = {
      name: args.name,
      role: args.role,
      interactive: args.interactive,
      textLimit,
    }
    return plan
  }

  if (args.op === 'watch') {
    const name = targetName(args.until, 'until')
    const role = optionalRole(args.role, 'role')
    const condition = args.condition ?? 'showing'
    if (!CONTROL_CONDITIONS.includes(condition)) {
      throw refusal(`condition must be one of ${CONTROL_CONDITIONS.join(', ')}.`)
    }
    if (args.expected !== undefined && typeof args.expected !== 'boolean') {
      throw refusal('expected must be a boolean.')
    }
    plan.steps = [{
      op: 'watch', name, role, condition, expected: args.expected ?? true, kind: 'watch',
    }]
    return plan
  }

  if (args.op === 'act') {
    if (!Array.isArray(args.steps) || !args.steps.length) {
      throw refusal('act requires between 1 and 12 steps.')
    }
    if (args.steps.length > MAX_STEPS) {
      throw refusal(`act supports at most ${MAX_STEPS} steps.`)
    }
    plan.steps = args.steps.map((step, index) => compileStep(step, index + 1))
    return plan
  }

  // apply
  const fields = args.fields ?? []
  const enable = args.enable ?? []
  if (!Array.isArray(fields)) throw refusal('fields must be an array of [name, text] pairs.')
  if (!Array.isArray(enable)) throw refusal('enable must be an array of control names.')
  const steps = []
  for (const [index, field] of fields.entries()) {
    if (!Array.isArray(field) || field.length !== 2) {
      throw refusal(`fields[${index}] must be a [control name, text] pair.`)
    }
    steps.push({
      op: 'set_text',
      name: targetName(field[0], `fields[${index}] name`),
      text: inputText(field[1], `fields[${index}] text`),
      kind: 'field',
    })
  }
  for (const [index, name] of enable.entries()) {
    steps.push({
      op: 'ensure_checked',
      name: targetName(name, `enable[${index}]`),
      kind: 'enable',
    })
  }
  let until
  if (args.until !== undefined) until = targetName(args.until, 'until')
  if (args.submit !== undefined) {
    const submit = targetName(args.submit, 'submit')
    steps.push({
      op: 'submit', name: submit, evidence: until ?? null, kind: 'submit',
    })
  } else if (until) {
    steps.push({
      op: 'watch', name: until, condition: 'showing', expected: true, kind: 'until',
    })
  }
  if (!steps.length) throw refusal('apply requires fields, enable or submit.')
  if (steps.length > MAX_STEPS) {
    throw refusal(`apply supports at most ${MAX_STEPS} steps.`)
  }
  plan.steps = steps
  return plan
}
