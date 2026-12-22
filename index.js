import { waitForState } from './lib/wait.js'
import { browserRefs } from './lib/browser-observe.js'
import { monitor, withInput } from './lib/arbiter.js'
import {
  guard, ok, refusal, refused as fail, verified, dispatched, mismatch,
} from './lib/receipt.js'
import { randomUUID } from 'node:crypto'
import { requestAtspi as defaultRequestAtspi, withAtspiSession } from './lib/atspi.js'
import { createProgress } from './lib/progress.js'
import { createSurface } from './lib/flow/surface.js'
import { createEngine } from './lib/flow/engine.js'
import { compileWorkflow } from './lib/flow/workflow.js'
import { compileBrowserFlow, runBrowserFlow } from './lib/flow/browser.js'

// Linux desktop control through AT-SPI and X11, with a separate Chromium CDP path.
export const name = 'dsh-cua-linux'

export const inject = ['tools']

// 宿主提供则用官方 defineTool 校验参数/输出；否则退化为身份函数，便于本地单测。
let defineTool = (def) => def
try {
  const mod = await import('@deepseek-ai/dsh-tools')
  if (mod && typeof mod.defineTool === 'function') defineTool = mod.defineTool
} catch {
  // 非 DSH 环境：走兜底
}

const OUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      result: { type: 'string', required: true },
    },
  },
  render: (_args, value) => [{ type: 'text', text: value.result }],
}

function fmtWindow(w) {
  return `wid=${w.wid} (0x${w.wid.toString(16)})  ${(w.app || '?').padEnd(16)} ${String(w.title || '(无标题)').slice(0, 40).padEnd(40)} ${w.w}x${w.h}+${w.x}+${w.y}`
}

export function apply(ctx, overrides = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('dsh-cua-linux: 需要 ctx.tools.register（宿主未注入 tools 服务）')
  }

  // Internal seam for offline tests and benchmarks; the host passes only ctx.
  const injectedRequest = typeof overrides?.requestAtspi === 'function'
  const requestAtspi = injectedRequest ? overrides.requestAtspi : defaultRequestAtspi
  const session = typeof overrides?.withSession === 'function'
    ? overrides.withSession
    : injectedRequest ? null : withAtspiSession
  const injectedWindow = typeof overrides?.accessibleWindow === 'function'
    ? overrides.accessibleWindow : null

  const progress = createProgress(ctx)
  const globalInputs = new Set(['activate', 'click', 'scroll', 'key', 'type', 'paste'].map(n => 'cua_linux_' + n))
  const register = (definition) => ctx.tools.register(defineTool({
    ...definition,
    description: globalInputs.has(definition.name)
      ? definition.description + ' 需桌面空闲 800ms，最多等 10 秒；USER_BUSY 时请先重新观察。'
      : definition.description,
    execute: progress.track(definition.name, definition.execute),
  }))

  register({
    name: 'cua_linux_progress',
    description: '为当前桌面任务设置进度卡标题，或报告任务最终结果。后续 CUA 工具会自动更新当前步骤。',
    parameters: {
      action: { type: 'string', enum: ['start', 'finish'], required: true, description: '开始任务或报告结果。' },
      task: { type: 'string', description: '开始时传入简短的总任务标题。' },
      total: { type: 'integer', description: '已知的 CUA 操作总步数。没有确定计划时省略。' },
      outcome: { type: 'string', enum: ['completed', 'aborted', 'failed'], description: '可选的最终结果，默认为 completed。' },
    },
    output: OUT,
    execute: guard(async ({ action, task, total, outcome = 'completed' }, exec) => {
      const session = exec?.agent?.session
      if (!session || !progress.available()) return fail('The X11 progress card is unavailable in this session.')
      if (action === 'finish') {
        if (!['completed', 'aborted', 'failed'].includes(outcome)) return fail('Unknown task outcome.')
        progress.finish(session, outcome)
        return ok('Task result reported to the progress card.')
      }
      if (action !== 'start' || !task?.trim()) return fail('Provide a task title to start progress.')
      if (total !== undefined && (!Number.isInteger(total) || total < 1)) {
        return fail('The optional step count must be a positive integer.')
      }
      progress.start(session, task, total)
      return ok('Task title registered. Subsequent CUA calls update the card automatically.')
    }),
  })

  const x11 = () => import('./lib/x11.js')
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  async function accessibleWindow(wid) {
    if (injectedWindow) return injectedWindow(wid)
    const x = await x11()
    return x.onDisplay(async () => {
      const target = await x.windowIdentity(wid)
      // Chromium-derived apps may publish the accessibility tree from a child process.
      target.allowDescendants = !!(target.pid && target.title) &&
        (await x.listWindows({ onlyMapped: false })).filter(
          (window) => window.pid === target.pid && window.title === target.title,
        ).length === 1
      return target
    }, true)
  }

  const surface = createSurface({ getWindow: accessibleWindow, requestAtspi })
  const engine = createEngine({ surface, getWindow: accessibleWindow, requestAtspi, session })

  // Serialize snapshots and targeted actions separately from global input.
  let desktop = Promise.resolve()
  const desktopGuard = (fn) => guard((args, exec) => {
    const run = desktop.then(() => {
      exec?.signal?.throwIfAborted()
      return fn(args, exec)
    })
    desktop = run.catch(() => {})
    return run
  })

  // Keep reads and targeted AT-SPI calls out of the global-input wait.
  const inputGuard = (fn, keyboard = false) => guard(async (args, exec) => {
    const x = await x11()
    return x.onDisplay(() => withInput(exec?.signal, async waiting => {
      await x.requireInput()
      return monitor(await x.connect(), x.call, waiting)
    },
      async (signal, checkFocus) => {
        await checkFocus?.()
        signal.throwIfAborted()
        surface.invalidateRecent()
        return fn(args, { signal }, checkFocus)
      }, { prepare: keyboard ? () => x.bindFocus(args.wid) : undefined }))
  })

  async function actVerifiedVisual({ wid = null, point = null, radius = 90, label = null }, action) {
    const x = await x11()
    const v = await import('./lib/verify.js')
    const before = await progress.withoutOverlays(() => x.captureRaw(wid))
    const box = point
      ? { x: point.x - before.offsetX - radius, y: point.y - before.offsetY - radius, w: radius * 2, h: radius * 2 }
      : null
    await action(x)
    for (const delay of [35, 65, 120, 180]) {
      await sleep(delay)
      let after
      try {
        after = await progress.withoutOverlays(() => x.captureRaw(wid))
      } catch {
        return { verified: null, text: 'Input dispatched; the resulting window could not be captured' }
      }
      if (before.width !== after.width || before.height !== after.height ||
          before.offsetX !== after.offsetX || before.offsetY !== after.offsetY) {
        return { verified: null, text: 'Input dispatched; the captured area changed size' }
      }
      const region = v.diffRGBA(before.rgba, after.rgba, 8, { width: before.width, box })
      const window = box ? v.diffRGBA(before.rgba, after.rgba) : null
      if (Math.max(region.ratio, window?.ratio || 0) >= 0.001) {
        return { verified: null, text: `Input dispatched; ${label || 'screen'} pixels changed. Verify the intended result.` }
      }
    }
    return { verified: null, text: 'Input dispatched; no visible result confirmed within the observation period' }
  }

  // A new observation of a window supersedes its previous element IDs.
  register({
    name: 'cua_linux_observe',
    description: 'Filter AT-SPI controls for an X11 window. Returns snapshot IDs, parent links, screen bounds and truncation. Text is opt-in; password contents are omitted.',
    parameters: {
      wid: { type: 'integer', required: true, description: 'Target X11 window id.' },
      limit: { type: 'integer', description: 'Nodes to scan before filtering, 1–500. Default 120.' },
      name: { type: 'string', description: 'Case-insensitive accessible name substring.' },
      role: { type: 'string', description: 'Exact AT-SPI role name, case-insensitive.' },
      interactive: { type: 'boolean', description: 'Only editable controls or controls exposing actions.' },
      textLimit: { type: 'integer', description: 'Max characters per control, 0–512. Default 0 (omit text).' },
    },
    output: OUT,
    execute: desktopGuard((args, exec) => engine.observe(args, exec)),
  })

  const conditions = ['visible', 'focused', 'enabled', 'showing', 'checked', 'selected', 'editable']
  register({
    name: 'cua_linux_wait',
    description: 'Wait without activating or changing the target. Check X11 visibility or focus, or the state of a control from an existing snapshot. Cancellable and bounded.',
    parameters: {
      wid: { type: 'integer', required: true, description: 'Target X11 window id.' },
      condition: { type: 'string', required: true, enum: conditions, description: 'Window: visible/focused. Control: focused/enabled/showing/checked/selected/editable.' },
      expected: { type: 'boolean', description: 'Expected state, default true.' },
      timeoutMs: { type: 'integer', description: '1–30000 ms, default 5000.' },
      snapshot: { type: 'string', description: 'Current control snapshot, required with element.' },
      element: { type: 'integer', description: 'Control ID from the snapshot.' },
    },
    output: OUT,
    execute: guard(async (args, exec) => {
      const { wid, condition, element, snapshot } = args
      const control = element !== undefined || snapshot !== undefined
      if (!Number.isInteger(wid) || wid <= 1 || !conditions.includes(condition)) return fail('Invalid wait target or condition.')
      if (control ? (!snapshot || !Number.isInteger(element) || element < 1 || condition === 'visible')
        : !['visible', 'focused'].includes(condition)) return fail('Incompatible condition or incomplete control reference.')
      await waitForState(async signal => {
        if (!control) {
          const x = await x11()
          signal.throwIfAborted()
          return condition === 'visible' ? x.isVisible(wid) : x.hasFocus(wid)
        }
        const state = await engine.readState(args, signal)
        return state[condition]
      }, args, exec?.signal)
      return ok(`Confirmed ${condition}=${args.expected ?? true}.`)
    }),
  })

  register({
    name: 'cua_linux_element',
    description: 'Invoke a listed AT-SPI action or replace an editable control’s text with Unicode. Set observeAfter=true to re-observe the same window in the same call and return a fresh snapshot as JSON; default false keeps the existing receipt and invalidates the snapshot.',
    parameters: {
      wid: { type: 'integer', required: true, description: 'Target X11 window id.' },
      snapshot: { type: 'string', required: true, description: 'Snapshot from cua_linux_observe.' },
      element: { type: 'integer', required: true, description: 'Element id in that snapshot.' },
      action: { type: 'string', description: 'Exact action name from the observation.' },
      expectState: { type: 'string', description: 'Optional action postcondition: checked, selected or focused. Read back once; no automatic retry.' },
      text: { type: 'string', description: 'Replacement text. Provide either action or text.' },
      observeAfter: { type: 'boolean', description: 'Re-observe the same window in this call after a dispatched action and return a fresh snapshot as JSON. Default false.' },
    },
    output: OUT,
    execute: desktopGuard((args, exec) => engine.operateElement(args, exec)),
  })

  register({
    name: 'cua_linux_flow',
    description:
      'Run a bounded declarative AT-SPI workflow on one X11 window: observe, act, apply or watch. ' +
      'Default mode=preview validates targets without dispatching; pass mode=execute to send input. ' +
      'At most 12 steps, default overall timeout 30 seconds. Structured fields are never executed as scripts. ' +
      'Returns JSON with status, completed, dispatched, verified, failedStep and metrics.',
    parameters: {
      op: { type: 'string', enum: ['observe', 'act', 'apply', 'watch'], required: true, description: 'Workflow operation.' },
      wid: { type: 'integer', required: true, description: 'Target X11 window id. One workflow targets one window.' },
      mode: { type: 'string', enum: ['preview', 'execute'], description: 'preview (default) never dispatches input; execute performs the steps.' },
      timeoutMs: { type: 'integer', description: 'Overall workflow timeout in ms, 1–30000. Default 30000.' },
      limit: { type: 'integer', description: 'Nodes to scan per observation, 1–500. Default 120 for observe, 500 otherwise.' },
      name: { type: 'string', description: 'observe: case-insensitive accessible name substring.' },
      role: { type: 'string', description: 'observe/watch: exact AT-SPI role name, case-insensitive.' },
      interactive: { type: 'boolean', description: 'observe: only editable or actionable controls.' },
      textLimit: { type: 'integer', description: 'observe: max characters per control, 0–512. Default 0.' },
      steps: {
        type: 'array',
        description: 'act: 1–12 explicit steps.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            op: { type: 'string', enum: ['click', 'set_text', 'wait', 'state'], required: true },
            name: { type: 'string', required: true, description: 'Exact AT-SPI accessible control name.' },
            role: { type: 'string', description: 'Optional exact AT-SPI role name.' },
            action: { type: 'string', description: 'click: optional explicit AT-SPI action name.' },
            text: { type: 'string', description: 'set_text: replacement text.' },
            expectState: { type: 'string', enum: ['checked', 'selected', 'focused'], description: 'click: optional state expected after the action.' },
            condition: { type: 'string', enum: ['enabled', 'showing', 'checked', 'selected', 'focused', 'editable'], description: 'wait/state: control state to inspect.' },
            expected: { type: 'boolean', description: 'wait/state: expected boolean state. Default true.' },
            timeoutMs: { type: 'integer', description: 'wait: per-step timeout in ms, 1–30000.' },
          },
        },
      },
      fields: {
        type: 'array',
        description: 'apply: [control name, text] pairs.',
        items: { type: 'array', items: { type: 'string' } },
      },
      enable: {
        type: 'array',
        description: 'apply: checkbox/switch control names that should end up checked.',
        items: { type: 'string' },
      },
      submit: { type: 'string', description: 'apply: button or menu item to activate once after fields and enable.' },
      until: { type: 'string', description: 'apply/watch: independent success control name to appear after submit, or the watch target.' },
      condition: { type: 'string', enum: ['enabled', 'showing', 'checked', 'selected', 'focused', 'editable'], description: 'watch: control state to wait for. Default showing.' },
      expected: { type: 'boolean', description: 'watch: expected boolean state. Default true.' },
    },
    output: OUT,
    execute: desktopGuard(async (args, exec) => {
      const plan = compileWorkflow(args)
      return engine.runWorkflow(plan, exec)
    }),
  })

  /** 把判定结果渲染成一行，失败时用 ⚠ 而不是静默的 ✓。 */
  // verified: true=✓ / false=⚠ / null=?(无法判定)。三种状态必须能区分开，
  // 把 null 画成 ✓ 等于撒谎。
  const line = (j) => `${j.verified === true ? '✓' : j.verified === false ? '⚠' : '?'} ${j.text}`

  register({
    name: 'cua_linux_probe',
    description:
      '分别报告 X11、XTEST、AT-SPI、CDP、进度卡和输入让行是否可用或未知。检查本地协议响应，不派发输入。',
    parameters: {
      cdpPorts: {
        type: 'string',
        description: '可选：要探测的 Chromium 调试端口，逗号分隔，默认 "9222,9333"。',
      },
    },
    output: OUT,
    execute: guard(async (args, exec) => {
      const { probe } = await import('./lib/probe.js')
      const ports = String(args.cdpPorts || '9222,9333')
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n < 65536)
      const report = await probe({ cdpPorts: ports, signal: exec?.signal, progressEnabled: progress.available() })
      return ok(report.text)
    }),
  })

  register({
    name: 'cua_linux_windows',
    description:
      '列出当前可见的 X11 窗口：可直接传给其他工具的十进制 wid、程序名（WM_CLASS）、标题、屏幕绝对坐标、尺寸，' +
      '按叠放顺序自上而下。只读，无需 XTEST；断线后最多重试一次。',
    parameters: {
      minArea: {
        type: 'integer',
        description: '可选：最小面积（像素²），默认 4，用于过滤 1x1 的辅助窗口。',
      },
    },
    output: OUT,
    execute: guard(async (args) => {
      const x = await x11()
      const wins = await x.listWindows({ minArea: args.minArea || 4 })
      if (!wins.length) return ok('（没有可见窗口）')
      const lines = wins.map((w, i) => `${i + 1}. ${fmtWindow(w)}`)
      return ok(`${wins.length} visible window(s), top to bottom:\n${lines.join('\n')}`)
    }),
  })

  register({
    name: 'cua_linux_activate',
    description: '将指定 X11 窗口提到前台并确认键盘焦点。不会点击窗口，也不会切换浏览器标签页。',
    parameters: {
      wid: { type: 'integer', required: true, description: '使用 cua_linux_windows 返回的十进制 wid。' },
    },
    output: OUT,
    execute: inputGuard(async ({ wid }, exec) => {
      const x = await x11()
      await x.ensureOnTop(wid, exec?.signal)
      return verified(`Window wid=${wid} has keyboard focus.`)
    }),
  })

  const screenshotImages = new WeakMap()
  function finalizeContent(exec, result) {
    const attachment = screenshotImages.get(exec)
    screenshotImages.delete(exec)
    if (attachment && !result.isError) return [...result.content, { type: 'image', attachment }]
  }

  async function saveScreenshot(png, outputPath, exec) {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const out = outputPath || path.join(os.tmpdir(), `cua-${randomUUID()}.png`)
    fs.writeFileSync(out, png, { flag: 'wx', mode: 0o600 })
    const attachments = ctx.get?.('attachments')
    const llm = ctx.get?.('llm')
    const config = exec?.agent?.session?.requestHeader?.()?.config
    const provider = config?.provider ?? exec?.agent?.options?.provider
    const model = config?.model ?? exec?.agent?.options?.model
    if (attachments?.saveImages && llm?.resolveModelInfo && provider && model && !exec.signal?.aborted) {
      try {
        const info = await llm.resolveModelInfo(provider, model, exec.signal)
        if (info.inputModalities?.includes('image') && !exec.signal?.aborted) {
          const [attachment] = await attachments.saveImages([{ data: png, mediaType: 'image/png' }])
          if (attachment) screenshotImages.set(exec, attachment)
        }
      } catch {
        // The returned PNG path is still usable.
      }
    }
    return out
  }

  register({
    name: 'cua_linux_screenshot',
    description:
      '按当前屏幕布局截图并写入 PNG 文件，返回绝对路径与尺寸，支持图像的模型可直接查看。不传 wid 抓全屏；传 wid 抓该窗口（内部抓 root 再裁，' +
      '避免 compositor 下对子窗口取图拿到黑图）。文件写在系统临时目录，可用路径直接查看。',
    parameters: {
      wid: { type: 'integer', description: '可选：直接使用 cua_linux_windows 输出的十进制 wid。' },
      path: { type: 'string', description: '可选：新建 PNG 路径（0600，不覆盖），默认在临时目录随机命名。' },
    },
    output: OUT,
    finalizeContent,
    execute: desktopGuard(async (args, exec) => {
      const x = await x11()
      const shot = await progress.withoutOverlays(() => x.screenshot(args.wid || null))
      const out = await saveScreenshot(shot.png, args.path, exec)
      const kb = (shot.png.length / 1024).toFixed(0)
      const offset = shot.offsetX || shot.offsetY
        ? `\nAdd (${shot.offsetX}, ${shot.offsetY}) to image coordinates for window-local input.`
        : ''
      return ok(`Screenshot ${shot.width}x${shot.height} (${kb}KB)\nPath: ${out}${offset}`)
    }),
  })

  register({
    name: 'cua_linux_click',
    description:
      '在窗口本地像素坐标处点击。默认先把窗口置顶（activate=true）——X11 下指针命中永远是最上层窗口，' +
      '如果坐标命中其他窗口，工具会拒绝点击。坐标以窗口左上角为原点。',
    parameters: {
      wid: { type: 'integer', required: true, description: '目标窗口 id。' },
      x: { type: 'integer', required: true, description: '窗口本地 x（像素）。' },
      y: { type: 'integer', required: true, description: '窗口本地 y（像素）。' },
      button: { type: 'integer', description: '1=左键（默认）2=中键 3=右键。' },
      count: { type: 'integer', description: '点击次数，默认 1（2 即双击）。' },
      activate: { type: 'boolean', description: '是否先置顶窗口，默认 true。' },
    },
    output: OUT,
    execute: inputGuard(async (args, exec) => {
      const x = await x11()
      // 先校验坐标：越界是确定性失败，不该靠"看画面有没有变"来发现
      const size = await x.windowSize(args.wid)
      if (args.x < 0 || args.y < 0 || args.x >= size.width || args.y >= size.height) {
        return fail(`✗ Out of bounds: window 0x${Number(args.wid).toString(16)} is ${size.width}x${size.height}, got (${args.x},${args.y})`)
      }
      if (args.activate !== false) await x.ensureOnTop(args.wid, exec?.signal)
      const j = await actVerifiedVisual({ wid: args.wid, point: { x: args.x, y: args.y } }, (X) =>
        X.click(args.wid, args.x, args.y, {
          button: args.button || 1, count: args.count || 1,
          signal: exec?.signal,
          onPointer: (point) => progress.pointer(point, true),
        }))
      return dispatched(`Clicked 0x${Number(args.wid).toString(16)} at (${args.x},${args.y}) button=${args.button || 1} count=${args.count || 1}\nVerify: ${line(j)}`)
    }),
  })

  register({
    name: 'cua_linux_key',
    description:
      '按组合键或特殊键，例如 "ctrl+t" / "shift+tab" / "Return" / "Escape" / "F5"。' +
      '已知目标时传 wid 校验焦点。若目标不在前台，先用 cua_linux_click 聚焦。',
    parameters: {
      wid: { type: 'integer', description: 'Optional focused window id. Input stops if the initially focused child changes, even when wid is omitted.' },
      combo: { type: 'string', required: true, description: '组合键，用 + 连接，如 "ctrl+shift+t"。' },
    },
    output: OUT,
    execute: inputGuard(async (args, exec, checkFocus) => {
      const j = await actVerifiedVisual({ wid: args.wid }, async (X) => {
        await X.pressKey(args.combo, args.wid, exec?.signal, checkFocus)
      })
      return dispatched(`Sent key: ${args.combo}\nVerify: ${line(j)}`)
    }, true),
  })

  const typeGuard = fn => {
    const run = inputGuard(fn, true)
    return (args, exec) => {
      if (/[^ -~]/.test(args?.text ?? '')) {
        return fail('Non-ASCII or control character: use cua_linux_element, cua_linux_paste, or browser CDP.')
      }
      return run(args, exec)
    }
  }

  const typeFocused = typeGuard(async (args, exec, checkFocus) => {
    const text = String(args.text ?? '')
    const j = await actVerifiedVisual({ wid: args.wid }, async (X) => {
      await X.typeAscii(text, args.wid, exec?.signal, checkFocus)
    })
    return dispatched(`Typed ${text.length} character(s)\nVerify: ${line(j)}`)
  })

  register({
    name: 'cua_linux_type',
    description:
      '逐字输入 ASCII 文本，回执不含原文（字母、数字、常用符号）。非 ASCII 字符（中文、emoji）会明确报错——' +
      'XTEST 只能发 keycode，产生不了输入法的 commit 事件，中文请用 cua_linux_element、cua_linux_paste 或浏览器 CDP。' +
      '注意：目标输入框若开着中文输入法，字母会进入候选串（composition）而不是直接上屏。',
    parameters: {
      wid: { type: 'integer', description: 'Optional focused window id. Input stops if the initially focused child changes, even when wid is omitted.' },
      text: { type: 'string', required: true, description: '要输入的 ASCII 文本。' },
    },
    output: OUT,
    execute: typeFocused,
  })

  const pasteFocused = inputGuard(async ({ wid, text }, exec, checkFocus) => {
    const { paste } = await import('./lib/clipboard.js')
    const j = await actVerifiedVisual({ wid }, () => paste(wid, text, exec?.signal, checkFocus))
    return dispatched(`Paste shortcut sent to window.\nVerify: ${line(j)}`)
  }, true)

  register({
    name: 'cua_linux_paste',
    description: 'Paste Unicode into an explicitly focused X11 window. Replaces the clipboard; prefer cua_linux_element when an editable control is available.',
    parameters: {
      wid: { type: 'integer', required: true, description: 'Focused target window id.' },
      text: { type: 'string', required: true, description: 'Text to place on the clipboard and paste.' },
    },
    output: OUT,
    execute: pasteFocused,
  })

  const inputElement = desktopGuard((args, exec) =>
    engine.operateElement(args, exec, args.mode === 'insert' ? 'insert_text' : 'set_text'))

  register({
    name: 'cua_linux_input',
    description: 'Replace or insert Unicode using an observed control and verify read-back. Without a control, insert only into the focused window after yielding; clipboard replacement requires explicit consent.',
    parameters: {
      wid: { type: 'integer', required: true, description: 'Target X11 window id.' },
      mode: { type: 'string', required: true, enum: ['replace', 'insert'], description: 'Replace all text or insert at the caret.' },
      text: { type: 'string', required: true, description: 'Text to enter. Empty replacement clears an observed field.' },
      snapshot: { type: 'string', description: 'Snapshot from cua_linux_observe; pair with element.' },
      element: { type: 'integer', description: 'Editable element in the snapshot.' },
      allowClipboard: { type: 'boolean', description: 'Allow clipboard replacement for focused non-ASCII insert only. Default false.' },
    },
    output: OUT,
    execute: guard(async ({ wid, mode, text, snapshot, element, allowClipboard }, exec) => {
      if (!Number.isInteger(wid) || wid <= 1 || !['replace', 'insert'].includes(mode) ||
          typeof text !== 'string' || text.includes('\0') || (mode === 'insert' && !text)) {
        return fail('Provide a window, a mode and valid text.')
      }
      if (snapshot !== undefined || element !== undefined) {
        if (!snapshot || !Number.isInteger(element) || element < 1) return fail('Provide both snapshot and element.')
        return inputElement({ wid, snapshot, element, mode, text }, exec)
      }
      if (mode === 'replace') return fail('Replacement requires an observed editable control.')
      if (/^[ -~]+$/.test(text)) return typeFocused({ wid, text }, exec)
      if (allowClipboard !== true) return fail('Use an observed control or explicitly allow clipboard replacement.')
      return pasteFocused({ wid, text }, exec)
    }),
  })

  register({
    name: 'cua_linux_scroll',
    description: '在窗口本地坐标处滚动滚轮。axis=v 垂直（默认），h 水平；dir=1 向下/向右，-1 向上/向左。',
    parameters: {
      wid: { type: 'integer', required: true, description: '目标窗口 id。' },
      x: { type: 'integer', required: true, description: '窗口本地 x。' },
      y: { type: 'integer', required: true, description: '窗口本地 y。' },
      notches: { type: 'integer', description: '滚动格数，默认 3。' },
      axis: { type: 'string', description: '"v"（默认）或 "h"。' },
      dir: { type: 'integer', description: '1 向下/向右（默认），-1 反向。' },
      activate: { type: 'boolean', description: '是否先置顶，默认 true。' },
    },
    output: OUT,
    execute: inputGuard(async (args, exec) => {
      const x = await x11()
      const size = await x.windowSize(args.wid)
      if (args.x < 0 || args.y < 0 || args.x >= size.width || args.y >= size.height) {
        return fail(`✗ Out of bounds: window is ${size.width}x${size.height}, got (${args.x},${args.y})`)
      }
      if (args.activate !== false) await x.ensureOnTop(args.wid, exec?.signal)
      const j = await actVerifiedVisual({ wid: args.wid, point: { x: args.x, y: args.y }, radius: 220 }, (X) =>
        X.scroll(args.wid, args.x, args.y, {
          notches: args.notches || 3,
          axis: args.axis === 'h' ? 'h' : 'v',
          dir: args.dir === -1 ? -1 : 1,
          signal: exec?.signal,
          onPointer: (point) => progress.pointer(point, false),
        }))
      return dispatched(`Scrolled 0x${Number(args.wid).toString(16)} at (${args.x},${args.y}) by ${args.notches || 3} notch(es)\nVerify: ${line(j)}`)
    }),
  })
  // ================= M2：Chromium CDP 通道 =================
  // 浏览器场景不要用像素：selector 定位、insertText 免输入法、视口坐标与窗口是否可见无关。

  const cdp = () => import('./lib/cdp.js')

  /** 每次调用按需建连（~10ms），不跨调用持有连接，避免失效 WS。 */
  async function withTab(args, exec, fn) {
    const m = await cdp()
    const port = Number(args.port) || 9222
    const c = new m.Cdp(port, undefined, exec?.signal)
    try {
      const tab = await c.attach(args.tab, args.targetId)
      return await fn(c, tab)
    } finally {
      c.close()
    }
  }

  const PORT_PARAM = { type: 'integer', description: '可选：Chromium 调试端口，默认 9222。' }
  const TAB_PARAMS = {
    port: PORT_PARAM,
    targetId: { type: 'string', description: '可选：精确匹配 cua_browser_pages 返回的 targetId，优先于 tab，失效不回退。' },
    tab: { type: 'string', description: '可选：未传 targetId 时按 URL 子串匹配（忽略大小写），必须唯一；两者都省略时只能有一个页面。' },
  }

  register({
    name: 'cua_browser_launch',
    description:
      '启动一个带 DevTools 调试端口的 Chromium（独立 profile，不影响用户正在用的浏览器），' +
      '已有 DevTools 端口时只复用，不打开 URL；端口占用或状态未知时拒绝启动。新实例最多等待 25 秒。' +
      '注意：普通 Chrome 实例未开放调试端口时，可用本工具启动一个独立实例走 CDP。若必须使用现有窗口或登录状态，改用 cua_linux_*。',
    parameters: {
      port: { type: 'integer', description: '调试端口，默认 9222。' },
      url: { type: 'string', description: '启动后打开的地址，默认 about:blank。' },
      headless: { type: 'boolean', description: '是否无头，默认 false。' },
    },
    output: OUT,
    execute: guard(async (args, exec) => {
      const m = await cdp()
      const port = args.port ?? 9222
      if (!Number.isInteger(port) || port < 1 || port > 65535) return fail('Invalid DevTools port.')
      const status = await m.inspectPort(port, 800, exec?.signal)
      if (status === 'available') {
        return ok(`Port ${port} already exposes a DevTools endpoint; reusing it (nothing was launched).`)
      }
      if (status !== 'closed') return fail('PORT_IN_USE: no confirmed DevTools endpoint; nothing was launched.')
      const proc = await m.launch({ port, signal: exec?.signal, url: args.url || 'about:blank', headless: !!args.headless })
      try {
        await m.waitReady(port, 25000, exec?.signal, proc)
      } catch (error) {
        // Never signal a reused instance or a process discovered by port.
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM')
        throw error
      }
      return verified(`Launched Chromium: pid=${proc.pid} port=${port}\nURL: ${args.url || 'about:blank'}`)
    }),
  })

  register({
    name: 'cua_browser_pages',
    description: '列出调试端口上的所有页面（targetId + 标题 + URL），用于选择目标 tab。只读。',
    parameters: { port: PORT_PARAM },
    output: OUT,
    execute: guard(async (args, exec) => {
      const m = await cdp()
      const port = args.port || 9222
      const c = new m.Cdp(port, undefined, exec?.signal)
      const tabs = await c.listTabs()
      if (!tabs.length) return ok('（没有页面）')
      return ok(tabs.map((t, i) => `${i + 1}. targetId=${t.id} ${t.title || '(无标题)'} — ${t.url}`).join('\n'))
    }),
  })

  register({
    name: 'cua_browser_goto',
    description: '导航并检查协议错误、页面稳定性和实际 URL。重定向或等待超时后先重新观察。',
    parameters: {
      url: { type: 'string', required: true, description: '目标地址。' },
      ...TAB_PARAMS,
    },
    output: OUT,
    execute: guard(async (args, exec) => {
      const target = URL.parse(args.url)
      if (!target) return fail('Expected an absolute navigation URL.')
      return withTab(args, exec, async (c) => {
        const response = await c.navigate(target.href, { wait: false })
        if (response.errorText) return mismatch(`Navigation failed: ${response.errorText}`)
        if (response.isDownload) return dispatched('Navigation triggered a download.', false)
        const settled = await c.settle({ timeoutMs: 12000 })
        const page = await c.evaluate('({ url: location.href, title: document.title, ready: document.readyState })')
        const evidence = `Landed on: ${page?.url || '(unknown)'}\nTitle: ${page?.title || '(empty)'}`
        if (!settled) return dispatched(`Navigation timeout.\n${evidence}`, false)
        if (page?.ready !== 'complete' || page.url !== target.href) {
          return dispatched(`Requested destination not confirmed.\n${evidence}`, false)
        }
        return verified(evidence)
      })
    }),
  })

  const refs = browserRefs()
  const ELEMENT_PARAMS = {
    ...TAB_PARAMS,
    selector: { type: 'string', description: '唯一 CSS 选择器，与 ref 二选一。' },
    ref: { type: 'string', description: 'cua_browser_observe 返回的短期控件引用，失效时须重新观察。' },
  }

  async function withElement(args, exec, fn) {
    if (args.ref === undefined && typeof args.selector === 'string' && args.selector.trim()) {
      return withTab(args, exec, c => fn(c, args.selector))
    }
    if (args.selector !== undefined || typeof args.ref !== 'string') {
      throw refusal('Provide exactly one selector or ref.')
    }
    const { snapshot } = refs.lookup(args)
    return withTab({ ...args, port: snapshot.port, targetId: snapshot.targetId }, exec,
      async c => fn(c, await refs.resolve(c, args)))
  }

  register({
    name: 'cua_browser_observe',
    description: '读取主文档控件的角色、名称、状态及短期 ref。可将 ref 交给 click 或 fill，不返回输入框的值。',
    parameters: {
      ...TAB_PARAMS,
      limit: { type: 'integer', description: '返回控件数上限 1–200，默认 100。' },
    },
    output: OUT,
    execute: guard(async (args, exec) => withTab(args, exec, async c => {
      const limit = Math.max(1, Math.min(200, args.limit ?? 100))
      return ok(JSON.stringify(await refs.observe(c, limit)))
    })),
  })

  register({
    name: 'cua_browser_flow',
    description:
      'Run a bounded declarative browser workflow on one explicit tab over one CDP connection. ' +
      'Steps support fill, click, key and expect with a selector or observed ref. Default mode=preview validates without input; ' +
      'pass mode=execute to dispatch. Checks target uniqueness each step, invalidates refs after navigation, ' +
      'never re-submits after a disconnect, and releases the connection at the end. At most 12 steps, default timeout 30 s.',
    parameters: {
      targetId: { type: 'string', description: 'Exact tab targetId from cua_browser_pages (preferred).' },
      tab: { type: 'string', description: 'Optional URL substring used only when targetId is omitted; must match exactly one page.' },
      port: { type: 'integer', description: 'Chromium debug port, default 9222.' },
      mode: { type: 'string', enum: ['preview', 'execute'], description: 'preview (default) never dispatches input; execute runs the steps.' },
      timeoutMs: { type: 'integer', description: 'Overall workflow timeout in ms, 1–30000. Default 30000.' },
      steps: {
        type: 'array',
        description: '1–12 explicit steps.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            op: { type: 'string', enum: ['fill', 'click', 'key', 'expect'], required: true },
            selector: { type: 'string', description: 'Unique CSS selector; for expect it must match one visible element.' },
            ref: { type: 'string', description: 'Short-lived ref from cua_browser_observe; invalid after navigation.' },
            text: { type: 'string', description: 'fill: text to insert. expect: optional expected text substring.' },
            key: { type: 'string', enum: ['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'] },
            timeoutMs: { type: 'integer', description: 'expect: wait timeout in ms, 1–30000.' },
          },
        },
      },
    },
    output: OUT,
    execute: guard(async (args, exec) => {
      const plan = compileBrowserFlow(args)
      return runBrowserFlow(plan, exec, { withTab, refs })
    }),
  })

  register({
    name: 'cua_browser_fill',
    description:
      '仅填写 ref 或 CSS selector 唯一匹配、可见、中心未遮挡且成功聚焦的可编辑输入框。走 Input.insertText，中文/emoji 直接写入，' +
      '不经过输入法、不占用剪贴板，回执不含原文。',
    parameters: {
      text: { type: 'string', required: true, description: '要填入的文本（任意 Unicode）。' },
      ...ELEMENT_PARAMS,
    },
    output: OUT,
    execute: guard(async (args, exec) => {
      const val = await withElement(args, exec, async (c, target) => {
        await c.fill(target, args.text)
        return c.readField(target)
      })
      // 闭环：读回值必须与写入一致，否则就是没进框（比如元素是只读的或被遮挡层接管）
      if (val === null) return dispatched('Input sent; field missing during verification.', false)
      if (val !== String(args.text)) return mismatch('Input sent; read-back mismatch.')
      return verified('Filled field\nVerify: ✓ read-back matches')
    }),
  })

  register({
    name: 'cua_browser_click',
    description:
      '仅点击 ref 或 CSS selector 唯一匹配、可见、启用且中心未遮挡的元素。发的是真实鼠标事件（dispatchMouseEvent + 元素中心点），' +
      'DOM 变化仅作观察，不代表点击达成目的；取消后仍尝试释放已按下的按钮，重试前请重新观察。',
    parameters: {
      ...ELEMENT_PARAMS,
    },
    output: OUT,
    execute: guard(async (args, exec) => {
      const v = await import('./lib/verify.js')
      const j = await withElement(args, exec, async (c, target) => {
        await c.watchBegin()
        await c.click(target)
        const watched = await c.watchWait({ timeoutMs: 350 })
        return v.judgeDom(watched.state)
      })
      return dispatched(`Clicked ${args.selector ?? args.ref}\nVerify: ${line(j)}`)
    }),
  })

  register({
    name: 'cua_browser_key',
    description: '向当前页面发送按键：Enter / Tab / Escape / Backspace / ArrowUp / ArrowDown / ArrowLeft / ArrowRight。',
    parameters: {
      key: { type: 'string', required: true, description: '按键名，如 "Enter"。' },
      ...TAB_PARAMS,
    },
    output: OUT,
    execute: guard(async (args, exec) => {
      const v = await import('./lib/verify.js')
      const j = await withTab(args, exec, async (c) => {
        await c.watchBegin()
        await c.press(args.key)
        const watched = await c.watchWait({ timeoutMs: 400 })
        return v.judgeDom(watched.state)
      })
      return dispatched(`Sent key: ${args.key}\nVerify: ${line(j)}`)
    }),
  })

  register({
    name: 'cua_browser_read',
    description: '读取页面文本：传 selector 取该元素 innerText，缺省取整个 body。',
    parameters: {
      selector: { type: 'string', description: '可选：CSS selector，默认 body。' },
      maxChars: { type: 'integer', description: '可选：最多返回多少字符，默认 4000。' },
      ...TAB_PARAMS,
    },
    output: OUT,
    execute: guard(async (args, exec) => {
      const text = await withTab(args, exec, (c) => c.text(args.selector || 'body'))
      const max = args.maxChars || 4000
      const clipped = text.length > max ? `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符）` : text
      return ok(clipped || '（空）')
    }),
  })

  register({
    name: 'cua_browser_screenshot',
    description:
      '页面截图写 PNG（走渲染管线，与窗口是否可见、是否被遮挡无关），返回路径，支持图像的模型可直接查看。',
    parameters: {
      path: { type: 'string', description: '可选：新建 PNG 路径（0600，不覆盖），默认在临时目录随机命名。' },
      ...TAB_PARAMS,
    },
    output: OUT,
    finalizeContent,
    execute: guard(async (args, exec) => {
      const png = await withTab(args, exec, (c) => c.screenshot())
      const out = await saveScreenshot(png, args.path, exec)
      return ok(`Screenshot (${(png.length / 1024).toFixed(0)}KB)\nPath: ${out}`)
    }),
  })

}
