import { refusal } from '../receipt.js'

const TOGGLE_PRIORITY = ['toggle', 'click', 'activate', 'press']
const BUTTON_PRIORITY = ['click', 'press', 'activate', 'toggle']

export function fold(value) {
  return String(value ?? '').toLowerCase()
}

export function matchesLocator(control, locator) {
  if (locator?.name !== undefined && fold(control?.name) !== fold(locator.name)) return false
  if (locator?.role !== undefined && fold(control?.role) !== fold(locator.role)) return false
  return true
}

// Locate exactly one control. Any ambiguity, truncation or missing target
// refuses before an input can be dispatched.
export function locateControl(controls, locator, { truncated = false } = {}) {
  if (!Array.isArray(controls)) throw refusal('Observation returned no controls.')
  if (truncated) {
    throw refusal('STOPPED_TRUNCATED: The observation is truncated; a unique target cannot be confirmed. Narrow the observation before acting.')
  }
  const matches = controls.filter(control => matchesLocator(control, locator))
  if (!matches.length) {
    throw refusal(`TARGET_NOT_FOUND: No control matches "${locator.name}".`)
  }
  if (matches.length > 1) {
    throw refusal(`AMBIGUOUS_CONTROL: ${matches.length} controls match "${locator.name}".`)
  }
  return matches[0]
}

export function countMatches(controls, locator) {
  return Array.isArray(controls) ? controls.filter(control => matchesLocator(control, locator)).length : 0
}

function parentSignature(controls, control) {
  if (!Number.isInteger(control?.parentId) || control.parentId < 1) return null
  const parent = controls[control.parentId - 1]
  if (!parent) return null
  return {
    path: parent.path,
    pid: parent.pid,
    name: fold(parent.name),
    role: fold(parent.role),
  }
}

// Capture the structural identity of one resolved control. Volatile states
// (checked/selected/focused/enabled/showing) are intentionally excluded.
export function bindingOf(controls, control) {
  if (!control) throw refusal('TARGET_NOT_FOUND: The control is missing.')
  return {
    label: String(control.name ?? ''),
    name: fold(control.name),
    role: fold(control.role),
    path: control.path,
    pid: control.pid,
    actions: [...(control.actions || [])].map(fold).sort(),
    editable: !!control.editable,
    parent: parentSignature(controls, control),
  }
}

// Re-locate a previously bound control after a refresh. The control must be
// unique by exact name and role, and its structural identity must be unchanged.
export function rebindControl(controls, binding, { truncated = false } = {}) {
  if (!Array.isArray(controls)) throw refusal('Observation returned no controls.')
  if (truncated) {
    throw refusal('STOPPED_TRUNCATED: The observation is truncated; a unique target cannot be confirmed. Narrow the observation before acting.')
  }
  if (!binding) throw refusal('TARGET_NOT_FOUND: No previous control binding is available.')
  const nameMatches = controls.filter(control => fold(control?.name) === binding.name)
  if (!nameMatches.length) {
    throw refusal(`TARGET_NOT_FOUND: The bound control "${binding.label}" is no longer present.`)
  }
  const matches = nameMatches.filter(control => fold(control?.role) === binding.role)
  if (!matches.length) {
    throw refusal(`CONTROL_CHANGED: "${binding.label}" changed (role); observe again.`)
  }
  if (matches.length > 1) {
    throw refusal(`AMBIGUOUS_CONTROL: ${matches.length} controls match the bound control "${binding.label}".`)
  }
  const current = matches[0]
  const signature = bindingOf(controls, current)
  const changed = []
  for (const key of ['path', 'pid', 'actions', 'editable', 'parent']) {
    if (JSON.stringify(signature[key]) !== JSON.stringify(binding[key])) changed.push(key)
  }
  if (changed.length) {
    throw refusal(`CONTROL_CHANGED: "${binding.label}" changed (${changed.join(', ')}); observe again.`)
  }
  return current
}

export function requireActionable(control, { editable = false, name = control?.name } = {}) {
  if (!control) throw refusal('TARGET_NOT_FOUND: The control is missing.')
  if (!control.enabled || !control.showing) {
    throw refusal(`TARGET_NOT_ACTIONABLE: "${name}" is not enabled and showing.`)
  }
  if (editable && !control.editable) {
    throw refusal(`TARGET_NOT_EDITABLE: "${name}" is not editable.`)
  }
  return control
}

export function chooseAction(control, { kind = 'button' } = {}) {
  const actions = Array.isArray(control?.actions) ? control.actions : []
  const priority = kind === 'toggle' ? TOGGLE_PRIORITY : BUTTON_PRIORITY
  for (const wanted of priority) {
    const hit = actions.find(action => fold(action) === wanted)
    if (hit) return hit
  }
  if (actions.length === 1) return actions[0]
  if (!actions.length) {
    throw refusal(`NO_ACTION: "${control?.name}" exposes no AT-SPI action.`)
  }
  throw refusal(`AMBIGUOUS_ACTION: "${control?.name}" exposes several actions; use cua_linux_element with an explicit action.`)
}
