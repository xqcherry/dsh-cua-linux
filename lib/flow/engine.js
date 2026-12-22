import { performance } from 'node:perf_hooks'
import { elementReceipt } from '../atspi.js'
import { guard, receiptOf, refused as fail, jsonReceipt, markDispatch, ok, refusal } from '../receipt.js'
import { waitForState } from '../wait.js'
import {
  bindingOf, chooseAction, countMatches, fold, locateControl, rebindControl, requireActionable,
} from './controls.js'
import { createMetrics } from './metrics.js'

// Unified AT-SPI execution path shared by the existing desktop tools and the
// declarative workflow runner. One call enters the desktop queue once; all
// target checks and cancellation checks stay in that task.
export function createEngine({ surface, getWindow, requestAtspi, session = null } = {}) {
  if (!surface || typeof getWindow !== 'function' || typeof requestAtspi !== 'function') {
    throw new Error('createEngine requires surface, getWindow and requestAtspi.')
  }

  function errorText(error, args) {
    let message = String(error?.message || error)
    if (args?.text && message.includes(args.text)) message = 'Input error.'
    return message
  }

  async function observe(args, exec) {
    const { wid, limit = 120, name, role, interactive, textLimit } = args
    const result = await surface.observe(
      { wid, limit, name, role, interactive, textLimit },
      exec?.signal,
    )
    if (result.missingIdentity) {
      return fail('This X11 window has no PID or title for AT-SPI matching.')
    }
    return ok(JSON.stringify(result))
  }

  async function readState(args, signal) {
    const target = await surface.resolve(args)
    signal?.throwIfAborted()
    const state = await requestAtspi({
      operation: 'state', window: target.window, node: target.node, limit: target.snapshot.limit,
    }, signal)
    surface.assertCurrent(args, target.snapshot)
    return state
  }

  async function operateElement(args, exec, operation = 'set_text') {
    if ((args.action === undefined) === (args.text === undefined)) return fail('Provide either action or text.')
    if (args.expectState !== undefined && (args.action === undefined ||
        !['checked', 'selected', 'focused'].includes(args.expectState))) {
      return fail('expectState requires an action and must be checked, selected or focused.')
    }
    if (args.observeAfter !== undefined && typeof args.observeAfter !== 'boolean') {
      return fail('observeAfter must be a boolean.')
    }
    const { snapshot, window, node } = await surface.resolve(args)
    surface.forget(args.wid)
    const result = await requestAtspi({
      operation: args.text === undefined ? 'action' : operation,
      window, node, limit: snapshot.limit, action: args.action, text: args.text, expectState: args.expectState,
    }, exec?.signal)
    if (args.observeAfter !== true) return elementReceipt(result, args)
    if (result?.dispatched !== true) {
      markDispatch('unknown')
      throw new Error('No AT-SPI acknowledgement.')
    }
    markDispatch('dispatched')
    return elementWithObservation({ args, exec, snapshot, window, result })
  }

  async function elementWithObservation({ args, exec, snapshot, window, result }) {
    const actionStatus = result.rejected ? 'rejected' : 'dispatched'
    const actionVerified = result.rejected ? false
      : typeof result.verified === 'boolean' ? result.verified : null
    const base = { actionStatus, verified: actionVerified }
    const actionFailed = actionStatus === 'rejected' || actionVerified === false

    function observationFailed(observationStatus, error) {
      const payload = {
        ...base, observationStatus, snapshot: null, controls: [], truncated: false, error,
      }
      return jsonReceipt(payload, actionFailed
        ? { status: 'failed', success: false, sent: true, confirmed: false }
        : { status: 'dispatched', success: false, sent: true, confirmed: actionVerified })
    }

    if (exec?.signal?.aborted) return observationFailed('cancelled', 'Cancelled before observation.')
    let freshWindow
    try {
      freshWindow = await getWindow(args.wid)
    } catch (error) {
      return observationFailed('failed', errorText(error, args))
    }
    if (!surface.sameWindow(freshWindow, window)) {
      return observationFailed('changed', 'The X11 window changed. Observe it again.')
    }
    if (exec?.signal?.aborted) return observationFailed('cancelled', 'Cancelled before observation.')
    let observation
    try {
      observation = await requestAtspi({
        operation: 'observe',
        window: freshWindow,
        limit: snapshot.limit,
        name: snapshot.query?.name,
        role: snapshot.query?.role,
        interactive: snapshot.query?.interactive,
        textLimit: 0,
      }, exec?.signal)
    } catch (error) {
      if (exec?.signal?.aborted) return observationFailed('cancelled', 'Cancelled during observation.')
      return observationFailed('failed', errorText(error, args))
    }
    if (exec?.signal?.aborted) return observationFailed('cancelled', 'Cancelled during observation.')
    if (!observation || !Array.isArray(observation.nodes)) {
      return observationFailed('failed', 'No AT-SPI observation returned.')
    }
    const { id, controls } = surface.remember(args.wid, {
      window: freshWindow,
      limit: snapshot.limit,
      query: snapshot.query,
      nodes: observation.nodes,
    })
    const payload = {
      ...base,
      observationStatus: 'fresh',
      snapshot: id,
      controls,
      truncated: !!observation.truncated,
    }
    if (actionFailed) {
      return jsonReceipt(payload, { status: 'failed', success: false, sent: true, confirmed: false })
    }
    if (actionVerified === true) {
      return jsonReceipt(payload, { status: 'verified', success: true, sent: true, confirmed: true })
    }
    return jsonReceipt(payload, { status: 'dispatched', success: true, sent: true, confirmed: null })
  }

  // ================= 声明式工作流 =================

  function describeError(error) {
    let message = String(error?.message || error || 'Step failed.')
    if (message.length > 500) message = message.slice(0, 500) + '…'
    return message
  }

  function isWaitTimeout(error) {
    return /WAIT_TIMEOUT/.test(String(error?.message || ''))
  }

  function classifyFailure(error, state, outerSignal, deadline) {
    if (outerSignal?.aborted) return 'cancelled'
    if (deadline?.signal?.aborted) return 'timeout'
    const message = String(error?.message || '')
    if (message.includes('FLOW_TIMEOUT') || message.includes('WAIT_TIMEOUT')) return 'timeout'
    if (state.dispatched > 0 || state.dispatchUnknown) return 'failed'
    return error?.refused ? 'refused' : 'failed'
  }

  function flowReceipt(payload, { confirmedFailure = false } = {}) {
    if (payload.status === 'verified' || payload.status === 'observed' || payload.status === 'preview') {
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

  async function observeFlow(plan, exec, metrics, query = {}) {
    const result = await surface.observe({
      wid: plan.wid,
      limit: plan.limit,
      name: query.name,
      role: query.role,
      interactive: query.interactive,
      textLimit: query.textLimit ?? 0,
      includeIdentity: true,
      reuseRecent: query.reuseRecent ?? true,
    }, exec?.signal)
    if (result.reused !== true) metrics.observe()
    if (result.missingIdentity) {
      throw refusal('This X11 window has no PID or title for AT-SPI matching.')
    }
    return result
  }

  async function performControlAction(plan, observation, control, actionArgs, exec, metrics, operation) {
    const args = { wid: plan.wid, snapshot: observation.snapshot, element: control.id, ...actionArgs }
    const out = await guard(() => operateElement(args, exec, operation))(args, exec)
    const detail = receiptOf(out) || { status: 'failed', dispatched: false, verified: null }
    if (detail.dispatched === true) metrics.dispatch()
    return { out, detail }
  }

  function noteAction(detail, state) {
    if (detail?.dispatched === true) state.dispatched++
    else if (detail?.dispatched === null) state.dispatchUnknown = true
  }

  function reasonOf(out) {
    return String(out?.result || 'Action failed.').slice(0, 500)
  }

  function findBinding(state, locator) {
    if (!state?.bindings) return null
    const name = fold(locator.name)
    const role = locator.role === undefined ? null : fold(locator.role)
    return state.bindings.find(binding =>
      binding.name === name && (role === null || binding.role === role)) || null
  }

  function rememberBinding(state, binding) {
    if (!state?.bindings) return
    const index = state.bindings.findIndex(bindingEntry =>
      bindingEntry.name === binding.name && bindingEntry.role === binding.role)
    if (index >= 0) state.bindings[index] = binding
    else state.bindings.push(binding)
  }

  function resolveTarget(obs, locator, state) {
    const binding = findBinding(state, locator)
    if (binding) return rebindControl(obs.controls, binding, { truncated: obs.truncated })
    return locateControl(obs.controls, locator, { truncated: obs.truncated })
  }

  async function verifyTextReadback(plan, step, exec, metrics, binding) {
    const length = Array.from(step.text).length
    if (length > 512) return null
    const textLimit = length === 0 ? 1 : length
    const obs = await observeFlow(plan, exec, metrics, {
      name: step.name, role: step.role, textLimit,
    })
    const control = binding
      ? rebindControl(obs.controls, binding, { truncated: obs.truncated })
      : locateControl(obs.controls, { name: step.name, role: step.role }, { truncated: obs.truncated })
    if (typeof control.text !== 'string' || control.textTruncated) return null
    return control.text === step.text
  }

  async function waitControl(plan, locator, condition, expected, exec, metrics, timeoutMs,
    { binding = null, strict = false } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw refusal('WAIT_TIMEOUT: state not confirmed.')
    }
    let first = true
    await waitForState(async signal => {
      metrics.wait()
      const obs = await observeFlow(plan, { signal }, metrics, {
        name: locator.name, role: locator.role, reuseRecent: first,
      })
      first = false
      let control
      try {
        control = binding
          ? rebindControl(obs.controls, binding, { truncated: obs.truncated })
          : locateControl(obs.controls, locator, { truncated: obs.truncated })
      } catch (error) {
        if (!strict && error?.refused && /^TARGET_NOT_FOUND:/.test(String(error.message))) return undefined
        throw error
      }
      const value = control[condition]
      return typeof value === 'boolean' ? value : undefined
    }, { expected, timeoutMs }, exec.signal)
    metrics.verify()
  }

  async function runStep(plan, step, index, exec, metrics, deadlineAt, state) {
    const remaining = () => Math.max(1, Math.ceil(deadlineAt - performance.now()))

    if (step.op === 'set_text') {
      const locator = { name: step.name, role: step.role }
      const length = Array.from(step.text).length
      const textLimit = Math.min(512, Math.max(1, length))
      const obs = await observeFlow(plan, exec, metrics, {
        name: step.name, role: step.role, textLimit,
      })
      const control = resolveTarget(obs, locator, state)
      requireActionable(control, { editable: true, name: step.name })
      const binding = bindingOf(obs.controls, control)
      rememberBinding(state, binding)
      if (typeof control.text === 'string' && !control.textTruncated && control.text === step.text) {
        return { status: 'skipped', verified: true, skipped: true }
      }
      const { out, detail } = await performControlAction(
        plan, obs, control, { text: step.text }, exec, metrics, 'set_text',
      )
      noteAction(detail, state)
      if (detail?.dispatched !== true) {
        return { status: 'failed', verified: detail?.dispatched === false ? false : null, reason: reasonOf(out) }
      }
      if (detail.verified === false) {
        return { status: 'failed', verified: false, reason: 'Text read-back mismatch.', confirmedFailure: true }
      }
      let verified = detail.verified === true ? true : null
      if (verified === null) verified = await verifyTextReadback(plan, step, exec, metrics, binding)
      if (verified === true) return { status: 'verified', verified: true }
      return {
        status: 'failed',
        verified: verified === false ? false : null,
        reason: verified === false ? 'Text read-back mismatch.' : 'Text read-back unavailable; stopped.',
        confirmedFailure: verified === false,
      }
    }

    if (step.op === 'click' || step.op === 'ensure_checked' || step.op === 'submit') {
      const locator = { name: step.name, role: step.role }
      const obs = await observeFlow(plan, exec, metrics, { name: step.name, role: step.role })
      const control = resolveTarget(obs, locator, state)
      requireActionable(control, { name: step.name })
      const binding = bindingOf(obs.controls, control)
      rememberBinding(state, binding)

      if (step.op === 'ensure_checked') {
        if (typeof control.checked !== 'boolean') {
          throw refusal(`STATE_UNKNOWN: "${step.name}" has no readable checked state.`)
        }
        if (control.checked === true) return { status: 'skipped', verified: true, skipped: true }
      }

      let actionName
      if (step.op === 'click' && step.action !== undefined) {
        if (!Array.isArray(control.actions) || !control.actions.includes(step.action)) {
          throw refusal(`NO_ACTION: "${step.name}" does not expose action "${step.action}".`)
        }
        actionName = step.action
      } else if (step.op === 'ensure_checked') {
        actionName = chooseAction(control, { kind: 'toggle' })
      } else {
        actionName = chooseAction(control, { kind: 'button' })
      }
      const expectState = step.op === 'ensure_checked' ? 'checked'
        : step.op === 'click' ? step.expectState : undefined
      const actionArgs = { action: actionName }
      if (expectState) actionArgs.expectState = expectState
      const { out, detail } = await performControlAction(
        plan, obs, control, actionArgs, exec, metrics, 'action',
      )
      noteAction(detail, state)
      if (detail?.dispatched !== true) {
        return { status: 'failed', verified: detail?.dispatched === false ? false : null, reason: reasonOf(out) }
      }
      if (detail.verified === false) {
        return { status: 'failed', verified: false, reason: reasonOf(out), confirmedFailure: true }
      }

      if (expectState) {
        const timeoutMs = Math.min(remaining(), 2000)
        try {
          await waitControl(
            plan, locator, expectState, true, exec, metrics, Math.max(1, timeoutMs),
            { binding, strict: true },
          )
          return { status: 'verified', verified: true }
        } catch (error) {
          if (exec.signal?.aborted) throw error
          if (isWaitTimeout(error)) {
            return { status: 'failed', verified: null, reason: `State ${expectState}=true was not observed before timeout.` }
          }
          throw error
        }
      }

      if (step.op === 'submit') {
        if (!step.evidence) return { status: 'dispatched', verified: null }
        try {
          await waitControl(
            plan, { name: step.evidence }, 'showing', true, exec, metrics, remaining(),
            { strict: false },
          )
          return { status: 'verified', verified: true }
        } catch (error) {
          if (exec.signal?.aborted) throw error
          if (isWaitTimeout(error)) {
            return { status: 'failed', verified: null, reason: 'Success evidence was not observed before timeout.' }
          }
          throw error
        }
      }
      return { status: 'dispatched', verified: null }
    }

    if (step.op === 'wait' || step.op === 'watch') {
      const locator = { name: step.name, role: step.role }
      const timeoutMs = Math.min(step.timeoutMs ?? remaining(), remaining())
      await waitControl(
        plan, locator, step.condition, step.expected, exec, metrics,
        Math.max(1, timeoutMs), { binding: findBinding(state, locator) },
      )
      return { status: 'verified', verified: true }
    }

    if (step.op === 'state') {
      const locator = { name: step.name, role: step.role }
      const obs = await observeFlow(plan, exec, metrics, { name: step.name, role: step.role })
      const control = resolveTarget(obs, locator, state)
      rememberBinding(state, bindingOf(obs.controls, control))
      const actual = control[step.condition]
      if (actual === step.expected) return { status: 'verified', verified: true }
      return {
        status: 'failed',
        verified: false,
        reason: `Expected ${step.condition}=${step.expected}, observed ${String(actual)}.`,
        confirmedFailure: true,
      }
    }

    throw refusal(`Unsupported step op "${step.op}".`)
  }

  function finishExecute(plan, state, status, failedStep, metrics) {
    const payload = {
      status,
      op: plan.op,
      mode: plan.mode,
      completed: state.completed,
      dispatched: state.dispatched,
      verified: state.verified,
      skipped: state.skipped,
      failedStep,
      steps: state.steps,
      ...(state.dispatchUnknown ? { dispatchUnknown: true } : {}),
      metrics: metrics.summary(),
    }
    return flowReceipt(payload, { confirmedFailure: state.confirmedFailure })
  }

  async function runExecute(plan, exec, metrics, deadline, outerSignal) {
    const deadlineAt = performance.now() + plan.timeoutMs
    const state = {
      completed: 0, dispatched: 0, verified: 0, skipped: 0,
      dispatchUnknown: false, confirmedFailure: false, steps: [], bindings: [],
    }
    let failedStep = null
    let current = { index: 0, op: plan.op, name: null }

    function recordFailure(error, step, index, beforeDispatch) {
      const status = classifyFailure(error, state, outerSignal, deadline)
      const stepDispatched = state.dispatched > beforeDispatch
      const reason = describeError(error)
      state.steps.push({
        index,
        op: step?.op ?? plan.op,
        name: step?.name ?? null,
        status,
        dispatched: stepDispatched,
        verified: null,
        reason,
      })
      failedStep = {
        index, op: step?.op ?? plan.op, name: step?.name ?? null, reason, dispatched: stepDispatched,
      }
      return status
    }

    try {
      exec.signal.throwIfAborted()
      const evidenceIndex = plan.steps.findIndex(step => step.evidence)
      if (evidenceIndex >= 0) {
        const evidenceStep = plan.steps[evidenceIndex]
        current = { index: evidenceIndex + 1, op: 'submit', name: evidenceStep.name }
        const before = state.dispatched
        try {
          const initial = await observeFlow(plan, exec, metrics, { name: evidenceStep.evidence })
          if (initial.truncated) {
            throw refusal('STOPPED_TRUNCATED: The observation is truncated; success evidence cannot be validated safely.')
          }
          if (countMatches(initial.controls, { name: evidenceStep.evidence }) > 0) {
            throw refusal(`EVIDENCE_PRESENT: "${evidenceStep.evidence}" already exists before submit; it cannot prove this workflow succeeded.`)
          }
        } catch (error) {
          const status = recordFailure(error, evidenceStep, evidenceIndex + 1, before)
          return finishExecute(plan, state, status, failedStep, metrics)
        }
      }

      for (let i = 0; i < plan.steps.length; i++) {
        const step = plan.steps[i]
        const index = i + 1
        current = { index, op: step.op, name: step.name }
        exec.signal.throwIfAborted()
        const before = state.dispatched
        let outcome
        try {
          outcome = await runStep(plan, step, index, exec, metrics, deadlineAt, state)
        } catch (error) {
          const status = recordFailure(error, step, index, before)
          return finishExecute(plan, state, status, failedStep, metrics)
        }
        const stepDispatched = state.dispatched > before
        state.steps.push({
          index,
          op: step.op,
          name: step.name,
          status: outcome.status,
          dispatched: stepDispatched,
          verified: outcome.verified ?? null,
          ...(outcome.skipped ? { skipped: true } : {}),
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        })
        if (outcome.status === 'failed') {
          state.confirmedFailure ||= outcome.confirmedFailure === true
          failedStep = {
            index, op: step.op, name: step.name,
            reason: outcome.reason || 'Step failed.', dispatched: stepDispatched,
          }
          return finishExecute(plan, state, 'failed', failedStep, metrics)
        }
        state.completed++
        if (outcome.verified === true) state.verified++
        if (outcome.skipped) state.skipped++
      }

      const status = state.steps.every(step => step.verified === true) ? 'verified' : 'dispatched'
      return finishExecute(plan, state, status, null, metrics)
    } catch (error) {
      const status = classifyFailure(error, state, outerSignal, deadline)
      if (!failedStep) {
        const reason = describeError(error)
        failedStep = { index: current.index, op: current.op, name: current.name, reason, dispatched: false }
        state.steps.push({
          index: current.index,
          op: current.op,
          name: current.name,
          status,
          dispatched: false,
          verified: null,
          reason,
        })
      }
      return finishExecute(plan, state, status, failedStep, metrics)
    }
  }

  async function runPreview(plan, exec, metrics, outerSignal, deadline) {
    try {
      exec.signal.throwIfAborted()
      const obs = await observeFlow(plan, exec, metrics)
      const steps = []
      let blocked = false
      for (let i = 0; i < plan.steps.length; i++) {
        const step = plan.steps[i]
        const info = { index: i + 1, op: step.op, name: step.name, status: 'planned' }
        let control = null
        try {
          control = locateControl(
            obs.controls, { name: step.name, role: step.role }, { truncated: obs.truncated },
          )
          info.resolved = true
          if (step.op === 'set_text') {
            info.editable = !!control.editable
            info.textLength = Array.from(step.text).length
            if (!control.editable) { info.status = 'blocked'; info.issue = 'not editable'; blocked = true }
          } else if (step.op === 'click' || step.op === 'ensure_checked' || step.op === 'submit') {
            if (!control.enabled || !control.showing) {
              info.status = 'blocked'; info.issue = 'not actionable'; blocked = true
            }
            if (step.op === 'ensure_checked') {
              if (typeof control.checked !== 'boolean') {
                info.status = 'blocked'; info.issue = 'checked state unknown'; blocked = true
              } else if (control.checked === true) {
                info.wouldSkip = true
              }
            }
            if (step.action !== undefined && !control.actions?.includes(step.action)) {
              info.status = 'blocked'; info.issue = 'action unavailable'; blocked = true
            }
          } else if (step.op === 'state' || step.op === 'wait' || step.op === 'watch') {
            info.matches = control[step.condition] === step.expected
          }
        } catch (error) {
          info.resolved = false
          if (error?.refused && /^TARGET_NOT_FOUND:/.test(String(error.message))) {
            info.status = 'unresolved'
          } else {
            info.status = 'blocked'
            info.issue = describeError(error)
            blocked = true
          }
        }
        if (step.evidence) {
          if (obs.truncated) {
            info.status = 'blocked'; info.issue = 'observation truncated'; blocked = true
          } else if (countMatches(obs.controls, { name: step.evidence }) > 0) {
            info.status = 'blocked'
            info.issue = 'success evidence already present before submit'
            blocked = true
          }
        }
        steps.push(info)
      }
      const payload = {
        status: 'preview',
        op: plan.op,
        mode: plan.mode,
        completed: 0,
        dispatched: 0,
        verified: 0,
        skipped: 0,
        blocked,
        failedStep: null,
        steps,
        metrics: metrics.summary(),
      }
      return flowReceipt(payload)
    } catch (error) {
      const status = classifyFailure(error, { dispatched: 0, dispatchUnknown: false }, outerSignal, deadline)
      const reason = describeError(error)
      const payload = {
        status,
        op: plan.op,
        mode: plan.mode,
        completed: 0,
        dispatched: 0,
        verified: 0,
        skipped: 0,
        failedStep: { index: 0, op: plan.op, name: null, reason, dispatched: false },
        steps: [],
        metrics: metrics.summary(),
      }
      return flowReceipt(payload)
    }
  }

  async function runObserve(plan, exec, metrics, outerSignal, deadline) {
    try {
      exec.signal.throwIfAborted()
      const result = await observeFlow(plan, exec, metrics, plan.observe)
      const payload = {
        status: 'observed',
        op: 'observe',
        mode: plan.mode,
        completed: 0,
        dispatched: 0,
        verified: 0,
        skipped: 0,
        failedStep: null,
        snapshot: result.snapshot,
        controls: result.controls.map(({ path, pid, ...control }) => control),
        scanned: result.scanned,
        truncated: !!result.truncated,
        metrics: metrics.summary(),
      }
      return flowReceipt(payload)
    } catch (error) {
      const status = classifyFailure(error, { dispatched: 0, dispatchUnknown: false }, outerSignal, deadline)
      const reason = describeError(error)
      const payload = {
        status,
        op: 'observe',
        mode: plan.mode,
        completed: 0,
        dispatched: 0,
        verified: 0,
        skipped: 0,
        failedStep: { index: 0, op: 'observe', name: null, reason, dispatched: false },
        steps: [],
        metrics: metrics.summary(),
      }
      return flowReceipt(payload)
    }
  }

  async function runWorkflow(plan, exec) {
    const execute = async () => {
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
      try {
        if (plan.op === 'observe') return await runObserve(plan, flowExec, metrics, outerSignal, deadline)
        if (plan.op === 'watch') return await runExecute(plan, flowExec, metrics, deadline, outerSignal)
        if (plan.mode === 'preview') return await runPreview(plan, flowExec, metrics, outerSignal, deadline)
        return await runExecute(plan, flowExec, metrics, deadline, outerSignal)
      } finally {
        surface.invalidateRecent?.()
        clearTimeout(timer)
      }
    }
    return typeof session === 'function' ? session(execute) : execute()
  }

  return { observe, readState, operateElement, runWorkflow }
}
