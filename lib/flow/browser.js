import { performance } from 'node:perf_hooks'
import { guard, jsonReceipt, receiptOf, refusal } from '../receipt.js'
import { waitForState } from '../wait.js'
import { createMetrics } from './metrics.js'

export const BROWSER_MAX_STEPS = 12
export const BROWSER_DEFAULT_TIMEOUT_MS = 30_000
const STEP_OPS = ['fill', 'click', 'key', 'expect']
const KEY_NAMES = ['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']
const TOP_KEYS = ['targetId', 'tab', 'port', 'mode', 'timeoutMs', 'steps']
const STEP_KEYS = ['op', 'selector', 'ref', 'text', 'key', 'timeoutMs']

function rejectUnknown(object, allowed, context) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw refusal(`${context}: unsupported field "${key}".`)
  }
}

function nonEmpty(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw refusal(`${label} must be a non-empty string without NUL characters.`)
  }
  return value
}

function optionalString(value, label, { allowEmpty = false } = {}) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.includes('\0') || (!allowEmpty && !value.trim())) {
    throw refusal(`${label} must be a valid string.`)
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
    throw refusal(`Step ${index}: op must be fill, click, key or expect.`)
  }
  const step = { op: raw.op }
  if (raw.op === 'fill' || raw.op === 'click') {
    if ((raw.selector === undefined) === (raw.ref === undefined)) {
      throw refusal(`Step ${index}: provide exactly one selector or ref.`)
    }
    if (raw.selector !== undefined) step.selector = nonEmpty(raw.selector, `Step ${index} selector`)
    if (raw.ref !== undefined) step.ref = nonEmpty(raw.ref, `Step ${index} ref`)
    if (raw.op === 'fill') {
      if (raw.text === undefined) throw refusal(`Step ${index}: fill requires text.`)
      step.text = optionalString(raw.text, `Step ${index} text`, { allowEmpty: true })
    } else if (raw.text !== undefined) {
      throw refusal(`Step ${index}: text is not valid for click.`)
    }
    if (raw.key !== undefined || raw.timeoutMs !== undefined) {
      throw refusal(`Step ${index}: key/timeoutMs are not valid for ${raw.op}.`)
    }
  } else if (raw.op === 'key') {
    if (!KEY_NAMES.includes(raw.key)) {
      throw refusal(`Step ${index}: key must be one of ${KEY_NAMES.join(', ')}.`)
    }
    step.key = raw.key
    for (const key of ['selector', 'ref', 'text', 'timeoutMs']) {
      if (raw[key] !== undefined) throw refusal(`Step ${index}: "${key}" is not valid for key.`)
    }
  } else {
    step.selector = nonEmpty(raw.selector, `Step ${index} selector`)
    if (raw.text !== undefined) step.text = optionalString(raw.text, `Step ${index} text`)
    if (raw.timeoutMs !== undefined) {
      step.timeoutMs = integerInRange(raw.timeoutMs, 1, 30_000, `Step ${index} timeoutMs`)
    }
    for (const key of ['ref', 'key']) {
      if (raw[key] !== undefined) throw refusal(`Step ${index}: "${key}" is not valid for expect.`)
    }
  }
  return step
}

export function compileBrowserFlow(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw refusal('Provide a structured browser workflow object.')
  }
  rejectUnknown(args, TOP_KEYS, 'browser flow')
  const targetId = optionalString(args.targetId, 'targetId')
  const tab = optionalString(args.tab, 'tab')
  if (!targetId && !tab) throw refusal('Provide targetId (preferred) or a unique tab substring.')
  const port = args.port ?? 9222
  integerInRange(port, 1, 65535, 'port')
  const mode = args.mode ?? 'preview'
  if (!['preview', 'execute'].includes(mode)) throw refusal('mode must be preview or execute.')
  const timeoutMs = args.timeoutMs ?? BROWSER_DEFAULT_TIMEOUT_MS
  integerInRange(timeoutMs, 1, 30_000, 'timeoutMs')
  if (!Array.isArray(args.steps) || !args.steps.length) {
    throw refusal('steps must contain between 1 and 12 steps.')
  }
  if (args.steps.length > BROWSER_MAX_STEPS) {
    throw refusal(`steps supports at most ${BROWSER_MAX_STEPS} steps.`)
  }
  return {
    targetId, tab, port, mode, timeoutMs,
    steps: args.steps.map((step, index) => compileStep(step, index + 1)),
  }
}

function sameDocument(a, b) {
  return !!a && !!b && a.id === b.id && a.loaderId === b.loaderId
}

function classifyFailure(error, state, outerSignal, deadline) {
  if (outerSignal?.aborted) return 'cancelled'
  if (deadline?.signal?.aborted) return 'timeout'
  const message = String(error?.message || '')
  if (message.includes('FLOW_TIMEOUT') || message.includes('WAIT_TIMEOUT')) return 'timeout'
  if (state.dispatched > 0 || state.dispatchUnknown) return 'failed'
  return error?.refused ? 'refused' : 'failed'
}

function describeError(error) {
  let message = String(error?.message || error || 'Step failed.')
  if (message.length > 500) message = message.slice(0, 500) + '…'
  return message
}

function browserReceipt(payload, { confirmedFailure = false } = {}) {
  if (payload.status === 'verified' || payload.status === 'preview') {
    return jsonReceipt(payload, {
      status: 'verified', success: true, sent: payload.dispatched > 0, confirmed: true,
    })
  }
  if (payload.status === 'dispatched') {
    return jsonReceipt(payload, {
      status: 'dispatched', success: true, sent: payload.dispatched > 0, confirmed: null,
    })
  }
  if (payload.status === 'refused') {
    return jsonReceipt(payload, { status: 'refused', success: false, sent: false, confirmed: null })
  }
  if (payload.status === 'failed') {
    const sent = payload.dispatchUnknown ? null : payload.dispatched > 0
    return jsonReceipt(payload, {
      status: 'failed', success: false, sent, confirmed: confirmedFailure ? false : null,
    })
  }
  const sent = payload.dispatchUnknown ? null : payload.dispatched > 0
  return jsonReceipt(payload, {
    status: sent === false ? 'refused' : 'dispatched', success: false, sent, confirmed: null,
  })
}

function basePayload(plan, state, status, failedStep, metrics, extra = {}) {
  return {
    status,
    mode: plan.mode,
    targetId: plan.targetId ?? null,
    completed: state.completed,
    dispatched: state.dispatched,
    verified: state.verified,
    skipped: state.skipped,
    failedStep,
    steps: state.steps,
    documentChanges: state.documentChanges,
    ...(state.dispatchUnknown ? { dispatchUnknown: true } : {}),
    ...extra,
    metrics: metrics.summary(),
  }
}

function targetName(step) {
  if (step.selector !== undefined) return step.selector
  if (step.ref !== undefined) return step.ref
  if (step.key !== undefined) return step.key
  return null
}

function isReceipt(value) {
  return !!value && typeof value === 'object' &&
    Object.hasOwn(value, 'ok') && Object.hasOwn(value, 'result')
}

async function guarded(fn, args, exec) {
  const out = await guard(async () => fn())(args, exec)
  if (isReceipt(out)) {
    return {
      failed: true,
      out,
      detail: receiptOf(out) || { status: 'failed', dispatched: false, verified: null },
    }
  }
  return { failed: false, value: out }
}

async function resolveTarget(c, plan, step, refs) {
  if (step.selector !== undefined) return step.selector
  return refs.resolve(c, {
    ref: step.ref,
    port: plan.port,
    targetId: plan.targetId ?? c.target.id,
    ...(plan.tab ? { tab: plan.tab } : {}),
  })
}

function expectExpression(step) {
  const selector = JSON.stringify(step.selector)
  const text = step.text === undefined ? 'null' : JSON.stringify(step.text)
  return `(() => {
    const matches = document.querySelectorAll(${selector});
    if (matches.length === 0) return 'missing';
    if (matches.length > 1) return 'ambiguous';
    const el = matches[0];
    if (!(el instanceof Element) || !el.isConnected || el.ownerDocument !== document) return 'stale';
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return 'hidden';
    const expected = ${text};
    if (expected !== null) {
      const actual = el.innerText ?? el.textContent ?? '';
      if (!actual.includes(expected)) return 'text';
    }
    return 'ok';
  })()`
}

async function evaluateExpect(c, step) {
  const state = await c.evaluate(expectExpression(step))
  if (state === 'ambiguous') {
    throw refusal(`AMBIGUOUS_ELEMENT: selector "${step.selector}" matches multiple elements.`)
  }
  return state
}

function previewExpression(step) {
  const selector = JSON.stringify(step.selector)
  const fill = step.op === 'fill'
  return `(() => {
    const matches = document.querySelectorAll(${selector});
    if (matches.length === 0) return 'missing';
    if (matches.length > 1) return 'ambiguous';
    const el = matches[0];
    if (!(el instanceof Element) || !el.isConnected || el.ownerDocument !== document) return 'stale';
    if (el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]')) return 'disabled';
    if (${fill ? 'true' : 'false'} && (el.readOnly || el.matches('[aria-readonly="true"]') ||
        !(el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement &&
          ['text', 'search', 'url', 'tel', 'email', 'password', 'number'].includes(el.type))))) {
      return 'not-editable';
    }
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return 'not-visible';
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) return 'obscured';
    return 'ok';
  })()`
}

function failureFromGuard(result, state, metrics) {
  const detail = result.detail
  let dispatched = false
  let unknown = false
  if (detail.dispatched === true) {
    state.dispatched++
    metrics.dispatch()
    dispatched = true
  } else if (detail.dispatched === null) {
    state.dispatchUnknown = true
    unknown = true
  }
  return { dispatched, unknown, detail }
}

async function runPreview(plan, exec, c, metrics, deadline, outerSignal, refs) {
  const state = {
    completed: 0, dispatched: 0, verified: 0, skipped: 0,
    dispatchUnknown: false, confirmedFailure: false, steps: [], documentChanges: 0,
  }
  let failedStep = null
  try {
    exec.signal.throwIfAborted()
    let document = await c.documentIdentity()
    const steps = []
    let blocked = false
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i]
      exec.signal.throwIfAborted()
      const current = await c.documentIdentity()
      if (!sameDocument(document, current)) {
        document = current
        state.documentChanges++
      }
      const info = { index: i + 1, op: step.op, target: targetName(step), status: 'planned' }
      try {
        if (step.op === 'fill' || step.op === 'click') {
          if (step.ref !== undefined) {
            await resolveTarget(c, plan, step, refs)
            info.resolved = true
          } else {
            const condition = await c.evaluate(previewExpression(step))
            info.resolved = condition === 'ok'
            if (condition === 'missing' || condition === 'stale') {
              info.status = 'unresolved'
            } else if (condition !== 'ok') {
              info.status = 'blocked'
              info.issue = condition.toUpperCase()
              blocked = true
            }
          }
          if (step.op === 'fill') info.textLength = Array.from(step.text).length
        } else if (step.op === 'key') {
          info.resolved = true
        } else {
          const condition = await evaluateExpect(c, step)
          info.matches = condition === 'ok'
          info.resolved = true
          if (condition === 'missing' || condition === 'hidden' || condition === 'text' || condition === 'stale') {
            info.status = 'unresolved'
          }
        }
      } catch (error) {
        if (exec.signal?.aborted || c.closed) throw error
        info.resolved = false
        if (error?.refused && /^(TARGET_NOT_FOUND|STALE_REF)/.test(String(error.message))) {
          info.status = 'unresolved'
        } else {
          info.status = 'blocked'
          info.issue = describeError(error)
          blocked = true
        }
      }
      steps.push(info)
    }
    const payload = {
      status: 'preview',
      mode: plan.mode,
      targetId: plan.targetId ?? c.target.id,
      completed: 0,
      dispatched: 0,
      verified: 0,
      skipped: 0,
      blocked,
      failedStep: null,
      steps,
      documentChanges: state.documentChanges,
      metrics: metrics.summary(),
    }
    return browserReceipt(payload)
  } catch (error) {
    const status = classifyFailure(error, state, outerSignal, deadline)
    const reason = describeError(error)
    failedStep = { index: 0, op: 'preview', target: null, reason, dispatched: false }
    const payload = basePayload(plan, state, status, failedStep, metrics)
    return browserReceipt(payload)
  }
}

async function runExecute(plan, exec, c, metrics, deadline, outerSignal, refs) {
  const state = {
    completed: 0, dispatched: 0, verified: 0, skipped: 0,
    dispatchUnknown: false, confirmedFailure: false, steps: [], documentChanges: 0,
  }
  let failedStep = null
  let document = null
  let pendingUnverified = false

  function recordFailure(error, step, index, beforeDispatch) {
    const status = classifyFailure(error, state, outerSignal, deadline)
    const stepDispatched = state.dispatched > beforeDispatch
    const reason = describeError(error)
    const entry = {
      index,
      op: step?.op ?? 'flow',
      target: step ? targetName(step) : null,
      status,
      dispatched: stepDispatched,
      verified: null,
      reason,
    }
    state.steps.push(entry)
    failedStep = {
      index, op: entry.op, target: entry.target, reason, dispatched: stepDispatched,
    }
    return status
  }

  try {
    exec.signal.throwIfAborted()
    document = await c.documentIdentity()
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i]
      const index = i + 1
      exec.signal.throwIfAborted()
      const current = await c.documentIdentity()
      if (!sameDocument(document, current)) {
        document = current
        state.documentChanges++
      }
      const before = state.dispatched
      let outcome
      try {
        if (step.op === 'fill') {
          const target = await resolveTarget(c, plan, step, refs)
          const result = await guarded(async () => {
            await c.fill(target, step.text)
            return { value: await c.readField(target) }
          }, { text: step.text }, exec)
          if (result.failed) {
            const failed = failureFromGuard(result, state, metrics)
            const reason = String(result.out.result || 'Fill failed.').slice(0, 500)
            outcome = {
              status: failed.detail.status === 'refused' && !failed.dispatched ? 'refused' : 'failed',
              verified: failed.detail.dispatched === false ? false : null,
              reason,
              confirmedFailure: failed.detail.verified === false,
            }
          } else {
            state.dispatched++
            metrics.dispatch()
            const value = result.value?.value
            if (value === null || value === undefined) {
              outcome = {
                status: 'failed', verified: null,
                reason: 'Field read-back unavailable; stopped.', confirmedFailure: false,
              }
            } else if (String(value) !== step.text) {
              outcome = {
                status: 'failed', verified: false,
                reason: 'Field read-back mismatch.', confirmedFailure: true,
              }
            } else {
              outcome = { status: 'verified', verified: true }
            }
          }
        } else if (step.op === 'click' || step.op === 'key') {
          const target = step.op === 'click' ? await resolveTarget(c, plan, step, refs) : null
          const result = await guarded(async () => {
            if (step.op === 'click') await c.click(target)
            else await c.press(step.key)
            return true
          }, {}, exec)
          if (result.failed) {
            const failed = failureFromGuard(result, state, metrics)
            const reason = String(result.out.result || 'Action failed.').slice(0, 500)
            outcome = {
              status: failed.detail.status === 'refused' && !failed.dispatched ? 'refused' : 'failed',
              verified: failed.detail.dispatched === false ? false : null,
              reason,
              confirmedFailure: failed.detail.verified === false,
            }
          } else {
            state.dispatched++
            metrics.dispatch()
            outcome = { status: 'dispatched', verified: null }
          }
        } else if (step.op === 'expect') {
          const remainingMs = () => Math.max(1, Math.ceil(plan.deadlineAt - performance.now()))
          const timeoutMs = Math.max(1, Math.min(step.timeoutMs ?? remainingMs(), remainingMs()))
          let lastError = null
          try {
            await waitForState(async signal => {
              metrics.wait()
              try {
                const condition = await evaluateExpect(c, step)
                lastError = null
                return condition === 'ok'
              } catch (error) {
                if (signal?.aborted || exec.signal?.aborted || c.closed) throw error
                if (error?.refused) throw error
                lastError = error
                return false
              }
            }, { expected: true, timeoutMs }, exec.signal)
            metrics.verify()
            outcome = { status: 'verified', verified: true }
          } catch (error) {
            if (exec.signal?.aborted) throw error
            if (/WAIT_TIMEOUT/.test(String(error?.message || ''))) {
              outcome = {
                status: 'failed', verified: null,
                reason: 'Expected condition was not observed before timeout.', confirmedFailure: false,
              }
            } else {
              throw error
            }
          }
        } else {
          throw refusal(`Unsupported browser step op "${step.op}".`)
        }
      } catch (error) {
        const status = recordFailure(error, step, index, before)
        return browserReceipt(
          basePayload(plan, state, status, failedStep, metrics),
          { confirmedFailure: state.confirmedFailure },
        )
      }

      const stepDispatched = state.dispatched > before
      state.steps.push({
        index,
        op: step.op,
        target: targetName(step),
        status: outcome.status,
        dispatched: stepDispatched,
        verified: outcome.verified ?? null,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      })
      if (outcome.status === 'failed' || outcome.status === 'refused') {
        state.confirmedFailure ||= outcome.confirmedFailure === true
        failedStep = {
          index,
          op: step.op,
          target: targetName(step),
          reason: outcome.reason || 'Step failed.',
          dispatched: stepDispatched,
        }
        const status = outcome.status === 'refused' && state.dispatched === 0 ? 'refused' : 'failed'
        return browserReceipt(
          basePayload(plan, state, status, failedStep, metrics),
          { confirmedFailure: state.confirmedFailure },
        )
      }
      state.completed++
      if (outcome.verified === true) state.verified++
      if (step.op === 'expect') pendingUnverified = false
      else if (outcome.verified !== true) pendingUnverified = true
    }
    const status = pendingUnverified ? 'dispatched' : 'verified'
    return browserReceipt(basePayload(plan, state, status, null, metrics))
  } catch (error) {
    const status = classifyFailure(error, state, outerSignal, deadline)
    if (!failedStep) {
      const reason = describeError(error)
      failedStep = { index: 0, op: 'flow', target: null, reason, dispatched: false }
      state.steps.push({
        index: 0, op: 'flow', target: null, status, dispatched: false, verified: null, reason,
      })
    }
    return browserReceipt(
      basePayload(plan, state, status, failedStep, metrics),
      { confirmedFailure: state.confirmedFailure },
    )
  }
}

export async function runBrowserFlow(plan, exec, { withTab, refs } = {}) {
  if (typeof withTab !== 'function' || !refs) {
    throw new Error('runBrowserFlow requires withTab and refs.')
  }
  const deadline = new AbortController()
  const timer = setTimeout(() => {
    deadline.abort(refusal(`FLOW_TIMEOUT: workflow timed out after ${plan.timeoutMs} ms.`))
  }, plan.timeoutMs)
  timer.unref?.()
  const outerSignal = exec?.signal
  const signal = outerSignal
    ? AbortSignal.any([outerSignal, deadline.signal])
    : deadline.signal
  const flowExec = { ...(exec || {}), signal }
  const metrics = createMetrics()
  const deadlineAt = performance.now() + plan.timeoutMs
  try {
    plan = { ...plan, deadlineAt }
    signal.throwIfAborted()
    return await withTab(
      { port: plan.port, targetId: plan.targetId, tab: plan.tab },
      flowExec,
      async c => plan.mode === 'preview'
        ? runPreview(plan, flowExec, c, metrics, deadline, outerSignal, refs)
        : runExecute(plan, flowExec, c, metrics, deadline, outerSignal, refs),
    )
  } catch (error) {
    const state = {
      completed: 0, dispatched: 0, verified: 0, skipped: 0,
      dispatchUnknown: false, confirmedFailure: false, steps: [], documentChanges: 0,
    }
    const status = classifyFailure(error, state, outerSignal, deadline)
    const reason = describeError(error)
    const payload = basePayload(plan, state, status, {
      index: 0, op: 'attach', target: plan.targetId ?? plan.tab ?? null, reason, dispatched: false,
    }, metrics)
    return browserReceipt(payload)
  } finally {
    clearTimeout(timer)
  }
}
