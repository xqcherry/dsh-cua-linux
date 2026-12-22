import { AsyncLocalStorage } from 'node:async_hooks'

// Scope transport events to one concurrent tool call. Keep the DSH wire shape exact.
const active = new AsyncLocalStorage()
const details = new WeakMap()

export function markDispatch(status = 'dispatched') {
  const state = active.getStore()
  if (state) state.status = status
}

export function receiptOf(out) {
  return details.get(out)
}

function receipt(status, ok, result, dispatched, verified) {
  const out = { ok, result }
  details.set(out, { status, dispatched, verified })
  return out
}

export const ok = result => receipt('verified', true, result, false, true)
export const verified = result => receipt('verified', true, result, true, true)
export const refused = result => receipt('refused', false, result, false, null)
export const dispatched = (result, success = true) =>
  receipt('dispatched', success, result + '\nObserve before retrying.', true, null)
export const mismatch = result => receipt('failed', false, result + '\nObserve before retrying.', true, false)

// Structured tool results keep the wire shape { ok, result } with pure JSON in result.
export function jsonReceipt(payload, { status = 'dispatched', success = true, sent = false, confirmed = null } = {}) {
  return receipt(status, success, JSON.stringify(payload), sent, confirmed)
}

export function refusal(message) {
  return Object.assign(new Error(message), { refused: true })
}

export const guard = fn => async (args, exec) => active.run({}, async () => {
  try {
    exec?.signal?.throwIfAborted()
    return await fn(args || {}, exec)
  } catch (err) {
    const status = active.getStore().status
    let message = String(err?.message || err)
    if (args?.text && message.includes(args.text)) message = 'Input error.'
    if (err?.counts) message = `${err.counts.reason}; dispatched ${err.counts.done}/${err.counts.total}.`
    if (status === 'partial' || status === 'dispatched') {
      const label = status === 'partial' ? 'Partially dispatched' : 'Dispatched; effect unknown'
      return receipt(status, false, `${label}: ${message} Observe before retrying.`, true, null)
    }
    if (status === 'unknown') {
      return receipt('failed', false, `Dispatch unknown: ${message} Observe before retrying.`, null, null)
    }
    if (err?.refused || exec?.signal?.aborted || err?.counts) return refused(`✗ ${message}`)
    return receipt('failed', false, `✗ ${message}`, false, null)
  }
})

export function progressLabel(out) {
  const detail = receiptOf(out)
  if (!detail) return '执行状态未知'
  switch (detail.status) {
    case 'verified': return detail.dispatched ? '效果已确认' : '工具执行完成'
    case 'dispatched': return '已派发 · 效果待确认'
    case 'partial': return '部分派发 · 请重新观察'
    case 'refused': return '未执行'
    case 'failed':
      if (detail.dispatched === null) return '派发情况未知 · 请重新观察'
      return detail.dispatched ? '已派发 · 验证失败' : '工具执行失败'
  }
}
