import { AsyncLocalStorage } from 'node:async_hooks'
import { expectInput } from './arbiter.js'
import { markDispatch, refusal } from './receipt.js'
/**
 * x11.js —— X11 后端（纯 JS，经 x11 包）。
 *
 * 设计要点（都是这次踩出来的）：
 *   1. 坐标统一：对外一律「窗口本地像素」，进出接口时换算成 root 坐标。
 *   2. 动作前必须 ensureOnTop：X11 指针命中永远是最上层窗口，窗口被挡时点击会
 *      静默打到别的窗口上，而且 XRaiseWindow 在 mutter 下无效，必须发 EWMH。
 *   3. 截图抓 root 再裁：对子窗口直接 GetImage 在 compositor 下常拿到黑图。
 *   4. 键盘走 GetKeyboardMapping 建 keysym→(keycode, shift) 表，不写死键码。
 */
import x11 from 'x11'
import { encodePNG, xImageToRGBA } from './png.js'

const sessions = new WeakMap()
const operation = new AsyncLocalStorage()
const lost = () => Object.assign(new Error('X11 disconnected. Observe the desktop again.'), { code: 'X11_LOST' })
const disconnected = error => ['X11_LOST', 'ECONNRESET', 'EPIPE', 'ENOTCONN'].includes(error?.code)

export function call(X, method, ...args) {
  const session = sessions.get(X)
  return new Promise((resolve, reject) => {
    if (session?.closed) return reject(lost())
    session?.pending.add(reject)
    const done = (error, value) => {
      session?.pending.delete(reject)
      if (error) {
        if (disconnected(error)) session?.disconnect()
        reject(error)
        return true // node-x11 must not emit this callback error a second time.
      }
      resolve(value)
    }
    try { X[method](...args, done) } catch (error) { done(error) }
  })
}

// Pin every step (including releases) to one connection. Only an explicit
// read boundary may start over, with a fresh connection and fresh atoms.
export async function onDisplay(fn, readOnly = false) {
  if (operation.getStore()) return fn()
  try {
    return await operation.run({}, fn)
  } catch (error) {
    if (!readOnly || !disconnected(error)) throw error
    return operation.run({}, fn)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const KEYSYMS = {
  Return: 0xff0d, Tab: 0xff09, Escape: 0xff1b, BackSpace: 0xff08, Delete: 0xffff,
  Left: 0xff51, Up: 0xff52, Right: 0xff53, Down: 0xff54,
  Home: 0xff50, End: 0xff57, Prior: 0xff55, Next: 0xff56,
  shift: 0xffe1, control: 0xffe3, alt: 0xffe9, super: 0xffeb,
}
for (let i = 1; i <= 12; i++) KEYSYMS[`F${i}`] = 0xffbe + i - 1

const MOD_ALIASES = {
  ctrl: 'control', control: 'control', shift: 'shift', alt: 'alt', super: 'super', meta: 'super',
}

let state = null
let connecting
let generation = 0

/** 建立（并复用）到 X server 的连接。 */
export async function connect() {
  const scope = operation.getStore()
  if (scope?.connection?.closed) throw lost()
  if (scope?.connection) return scope.connection
  if (!state) {
    connecting ??= openDisplay().finally(() => { connecting = undefined })
    await connecting
  }
  if (!state || state.closed) throw lost()
  if (scope) scope.connection = state
  return state
}

export async function requireInput() {
  const connection = await connect()
  connection.xtest ??= call(connection.X, 'require', 'xtest').catch(error => {
    connection.xtest = undefined
    throw error
  })
  const xtest = await connection.xtest
  if (connection.closed) throw lost()
  return xtest
}

async function openDisplay() {
  const display = await new Promise((res, rej) => {
    x11.createClient((err, d) => (err ? rej(err) : res(d)))
  })
  const X = display.client
  const connection = { generation: ++generation, display, X, root: display.screen[0].root, pending: new Set(), closed: false }
  const disconnect = () => {
    if (connection.closed) return
    connection.closed = true
    if (state === connection) state = null
    if (connection.clipboard) connection.clipboard.data = null
    for (const reject of connection.pending) reject(lost())
    connection.pending.clear()
    X.stream?.destroy?.()
  }
  connection.disconnect = disconnect
  sessions.set(X, connection)
  X.on('end', disconnect)
  X.stream?.once('close', disconnect)
  X.on('error', error => {
    if (disconnected(error) || X.stream?.destroyed) disconnect()
  })
  try {
    connection.atoms = {
      netWmName: await call(X, 'InternAtom', false, '_NET_WM_NAME'),
      utf8: await call(X, 'InternAtom', false, 'UTF8_STRING'),
      netClientListStacking: await call(X, 'InternAtom', false, '_NET_CLIENT_LIST_STACKING'),
      netActiveWindow: await call(X, 'InternAtom', false, '_NET_ACTIVE_WINDOW'),
      netWmPid: await call(X, 'InternAtom', false, '_NET_WM_PID'),
    }
    if (connection.closed) throw lost()
    state = connection
  } catch (error) {
    disconnect()
    throw error
  }
}

export function close() {
  state?.disconnect()
}

async function getPropData(wid, atom, maxLen = 4096) {
  const { X } = await connect()
  const p = await call(X, 'GetProperty', false, wid, atom, 0, 0, maxLen)
  return p?.data && p.data.length ? p.data : null
}

async function getTitle(wid) {
  const { atoms } = await connect()
  const utf8 = await getPropData(wid, atoms.netWmName)
  if (utf8) return utf8.toString('utf8')
  const legacy = await getPropData(wid, (await connect()).X.atoms.WM_NAME)
  return legacy ? legacy.toString('latin1').replace(/\0+$/, '') : ''
}

async function getApp(wid) {
  const { X } = await connect()
  const data = await getPropData(wid, X.atoms.WM_CLASS)
  if (!data) return ''
  const parts = data.toString('latin1').split('\0').filter(Boolean)
  return parts[1] || parts[0] || ''
}

async function getPid(wid) {
  const { atoms } = await connect()
  const data = await getPropData(wid, atoms.netWmPid, 16)
  return data && data.length >= 4 ? data.readUInt32LE(0) : null
}

/**
 * 枚举可见窗口。
 * @returns {Promise<Array<{wid:number,app:string,title:string,x:number,y:number,w:number,h:number,pid:number|null}>>}
 */
export function listWindows(options) {
  return onDisplay(() => readListWindows(options), true)
}

async function readListWindows({ minArea = 4, onlyMapped = true } = {}) {
  const { X, root, atoms } = await connect()
  const managed = await getPropData(root, atoms.netClientListStacking)
  const windows = []
  if (managed) {
    for (let offset = 0; offset + 4 <= managed.length; offset += 4) {
      windows.push(managed.readUInt32LE(offset))
    }
  } else {
    windows.push(...(await call(X, 'QueryTree', root)).children)
  }

  const rows = await Promise.all(windows.map(async (wid) => {
    try {
      const attrs = await call(X, 'GetWindowAttributes', wid)
      if (onlyMapped && attrs.mapState !== 2) return null
      const g = await call(X, 'GetGeometry', wid)
      if (g.width * g.height < minArea) return null
      const tc = await call(X, 'TranslateCoordinates', wid, root, 0, 0)
      const [app, title, pid] = await Promise.all([getApp(wid), getTitle(wid), getPid(wid)])
      return { wid, app, title, pid, x: tc.destX, y: tc.destY, w: g.width, h: g.height }
    } catch (error) {
      if (disconnected(error)) throw error
      return null
    }
  }))

  // QueryTree 是自下而上，反过来 = 自顶向下（越靠前越上层）
  return rows.filter(Boolean).reverse()
}

/** 把窗口提到最前并抢焦点（EWMH _NET_ACTIVE_WINDOW，mutter 只认这个）。 */
export function windowIdentity(wid) {
  return onDisplay(() => readWindowIdentity(wid), true)
}

async function readWindowIdentity(wid) {
  const [pid, title] = await Promise.all([getPid(wid), getTitle(wid)])
  return { wid, pid, title, generation: (await connect()).generation }
}

export function isVisible(wid) {
  return onDisplay(() => readIsVisible(wid), true)
}

async function readIsVisible(wid) {
  const { X } = await connect()
  try {
    return (await call(X, 'GetWindowAttributes', wid)).mapState === 2
  } catch (error) {
    if (error.error === 3) return false // BadWindow: destroyed or not created yet.
    throw error
  }
}

export function hasFocus(wid) {
  return onDisplay(() => readHasFocus(wid), true)
}

async function readHasFocus(wid) {
  const { X, root } = await connect()
  let { focus } = await call(X, 'GetInputFocus')
  while (focus > 1 && focus !== root) {
    if (focus === wid) return true
    focus = (await call(X, 'QueryTree', focus)).parent
  }
  return false
}

export async function requireFocus(wid) {
  if (!(await hasFocus(wid))) throw refusal('The target window does not have keyboard focus.')
}

export async function ensureOnTop(wid, signal) {
  if (await hasFocus(wid)) return
  const { X, root, atoms } = await connect()
  const ev = Buffer.alloc(32)
  ev[0] = 33            // ClientMessage
  ev[1] = 32            // format = 32
  ev.writeUInt32LE(wid >>> 0, 4)
  ev.writeUInt32LE(atoms.netActiveWindow >>> 0, 8)
  ev.writeUInt32LE(2, 12)   // source indication: 2 = pager（绕过防焦点窃取）
  ev.writeUInt32LE(0, 16)   // timestamp: CurrentTime
  const active = await getPropData(root, atoms.netActiveWindow, 1)
  ev.writeUInt32LE(active?.length >= 4 ? active.readUInt32LE(0) : 0, 20)
  ev.writeUInt32LE(0, 24)
  ev.writeUInt32LE(0, 28)
  // SubstructureRedirectMask | SubstructureNotifyMask
  signal?.throwIfAborted()
  await call(X, 'SendEvent', root, false, 0x00180000, ev)
  markDispatch('partial')
  for (let attempt = 0; attempt < 12; attempt++) {
    signal?.throwIfAborted()
    if (await hasFocus(wid)) return
    await sleep(25)
  }
  throw new Error('The window manager did not focus the requested window.')
}

/** 窗口本地坐标 -> root 坐标。 */
export async function toRoot(wid, x, y) {
  const { X, root } = await connect()
  const tc = await call(X, 'TranslateCoordinates', wid, root, Math.round(x), Math.round(y))
  return { x: tc.destX, y: tc.destY }
}

async function fakeInput(type, detail, x = 0, y = 0, signal, dispatched) {
  // ⚠️ 第 4 个参数是 root window，不是「窗口 id 可有可无」——传 0 时按键会被
  //    服务器静默丢弃（按钮/移动恰好还能用，所以很容易误判成"注入器是好的"）。
  const connection = await connect()
  const { X, root } = connection
  const xtest = await requireInput()
  if (connection.closed) throw lost()
  signal?.throwIfAborted()
  expectInput(type, detail)
  xtest.FakeInput(type, detail, 0, root, Math.round(x), Math.round(y))
  if ([2, 4, 6].includes(type)) markDispatch('partial')
  dispatched?.()
  X.Flush?.()
  await sleep(18)
}

/** 把指针移到窗口本地坐标。 */
export async function movePointer(wid, x, y, signal) {
  const p = await toRoot(wid, x, y)
  await fakeInput(6, 0, p.x, p.y, signal)   // 6 = MotionNotify
  return p
}

/**
 * 点击。button: 1 左 / 2 中 / 3 右。
 * 依赖：调用方应先 ensureOnTop，否则命中的可能是别的窗口。
 */
async function requirePointerTarget(wid, point) {
  const { X, root } = await connect()
  let current = root
  while (current) {
    const hit = await call(X, 'QueryPointer', current)
    if (hit.rootX !== point.x || hit.rootY !== point.y) break
    if (current === wid) return
    current = hit.child
  }
  throw new Error('The pointer does not hit the target window at the requested position.')
}

function interrupted(error, done, total, signal) {
  const reason = signal?.aborted ? (signal.reason?.refused ? 'USER_BUSY' : 'CANCELLED') : error.message
  if (done === total && total > 0) markDispatch()
  const err = new Error(`${reason}; dispatched ${done}/${total}.`, { cause: error })
  err.counts = { reason, done, total }
  return err
}

function buttons(wid, x, y, button, count, options) {
  return onDisplay(() => doButtons(wid, x, y, button, count, options))
}

async function doButtons(wid, x, y, button, count, { onPointer, signal }) {
  let done = 0
  try {
    const p = await movePointer(wid, x, y, signal)
    while (done < count) {
      signal?.throwIfAborted()
      await requirePointerTarget(wid, p)
      signal?.throwIfAborted()
      onPointer?.(p)
      let held = false
      try {
        await fakeInput(4, button, p.x, p.y, signal, () => { held = true; done++ })
      } finally {
        if (held) await fakeInput(5, button, p.x, p.y)
      }
    }
    signal?.throwIfAborted()
    markDispatch()
  } catch (err) {
    throw interrupted(err, done, count, signal)
  }
}

export function click(wid, x, y, options = {}) {
  return buttons(wid, x, y, options.button ?? 1, options.count ?? 1, options)
}

export function scroll(wid, x, y, options = {}) {
  const { axis = 'v', dir = 1, notches = 3 } = options
  const btn = axis === 'h' ? (dir > 0 ? 7 : 6) : (dir > 0 ? 5 : 4)
  return buttons(wid, x, y, btn, Math.abs(notches), options)
}

async function ensureKeymap() {
  const { X } = await connect()
  const rows = await call(X, 'GetKeyboardMapping', 8, 248)
  const map = new Map()
  rows.forEach((row, i) => {
    const keycode = 8 + i
    row.slice(0, 2).forEach((ks, level) => {
      if (ks && !map.has(ks)) map.set(ks, { keycode, shift: level % 2 === 1 })
    })
  })
  return map
}

function keysymOf(name) {
  if (Object.prototype.hasOwnProperty.call(KEYSYMS, name)) return KEYSYMS[name]
  if (name.length === 1) {
    const o = name.charCodeAt(0)
    if (o >= 0x20 && o <= 0x7e) return o
    throw new Error(`非 ASCII 字符 ${name} 无法用 XTEST 注入，请走剪贴板/CDP`)
  }
  throw new Error(`未知按键: ${name}`)
}

// Bind the actual focused child, not just its top-level window.
export async function bindFocus(wid) {
  const { X, root } = await connect()
  const { focus } = await call(X, 'GetInputFocus')
  if (!(focus > 1) || focus === root) throw refusal('No focused input window.')
  if (wid !== undefined) await requireFocus(wid)
  return async () => {
    if ((await call(X, 'GetInputFocus')).focus !== focus) throw new Error('FOCUS_CHANGED')
  }
}

function chord(map, keysym, modifiers = []) {
  const hit = map.get(keysym)
  if (!hit) throw refusal('The current keyboard layout cannot send that key.')
  const mods = new Set(modifiers)
  if (hit.shift) mods.add('shift')
  const codes = [...mods].map(name => {
    const mod = map.get(KEYSYMS[name])
    if (!mod) throw refusal('Unsupported modifier or keyboard layout.')
    return mod.keycode
  })
  return [...new Set([...codes, hit.keycode])]
}

async function sendChords(plan, checkFocus, signal) {
  let done = 0
  try {
    for (const codes of plan) {
      const held = []
      try {
        for (const code of codes) {
          signal?.throwIfAborted()
          await checkFocus()
          await fakeInput(2, code, 0, 0, signal, () => {
            held.push(code)
            if (code === codes.at(-1)) done++
          })
        }
      } finally {
        let failure
        for (const code of held.reverse()) {
          try { await fakeInput(3, code) } catch (err) { failure ??= err }
        }
        if (failure) throw failure
      }
    }
    signal?.throwIfAborted()
    markDispatch()
  } catch (err) {
    throw interrupted(err, done, plan.length, signal)
  }
}

export function pressKey(combo, wid, signal, checkFocus) {
  return onDisplay(() => doPressKey(combo, wid, signal, checkFocus))
}

async function doPressKey(combo, wid, signal, checkFocus) {
  signal?.throwIfAborted()
  checkFocus ??= await bindFocus(wid)
  const parts = String(combo).split('+').map(s => s.trim()).filter(Boolean)
  const base = parts.pop()
  if (!base) throw new Error('Missing key.')
  const mods = parts.map(m => MOD_ALIASES[m.toLowerCase()])
  const map = await ensureKeymap()
  await sendChords([chord(map, keysymOf(base), mods)], checkFocus, signal)
}

export function typeAscii(text, wid, signal, checkFocus) {
  return onDisplay(() => doTypeAscii(text, wid, signal, checkFocus))
}

async function doTypeAscii(text, wid, signal, checkFocus) {
  signal?.throwIfAborted()
  checkFocus ??= await bindFocus(wid)
  const map = await ensureKeymap()
  const plan = Array.from(String(text), ch => {
    const code = ch.codePointAt(0)
    if (code < 32 || code > 126) throw refusal('Only printable ASCII is supported.')
    return chord(map, code)
  })
  await sendChords(plan, checkFocus, signal)
}

/**
 * 抓原始像素（RGBA），用于动作前后的差异比较——不做 PNG 编码，快得多。
 * @returns {Promise<{width:number,height:number,rgba:Buffer}>}
 */
export function captureRaw(win) {
  return onDisplay(() => readCaptureRaw(win), true)
}

async function readCaptureRaw(win = null) {
  const { X, root } = await connect()
  const screen = await call(X, 'GetGeometry', root)
  let x = 0, y = 0, w = screen.width, h = screen.height
  let offsetX = 0, offsetY = 0
  if (win) {
    const g = await call(X, 'GetGeometry', win)
    const tc = await call(X, 'TranslateCoordinates', win, root, 0, 0)
    x = Math.max(0, tc.destX)
    y = Math.max(0, tc.destY)
    offsetX = x - tc.destX
    offsetY = y - tc.destY
    w = Math.min(tc.destX + g.width, screen.width) - x
    h = Math.min(tc.destY + g.height, screen.height) - y
    if (w <= 0 || h <= 0) throw new Error('窗口不在屏幕可见区域')
  }
  const img = await call(X, 'GetImage', 2, root, x, y, w, h, 0xffffffff)
  return { width: w, height: h, offsetX, offsetY, rgba: xImageToRGBA(img.data, w, h) }
}

/**
 * 截图。win 为空则抓全屏。
 * @returns {Promise<{width:number,height:number,png:Buffer}>}
 */
export async function screenshot(win = null) {
  const raw = await captureRaw(win)
  const { width, height, offsetX, offsetY, rgba } = raw
  return { width, height, offsetX, offsetY, png: encodePNG(width, height, rgba) }
}

/**
 * 只抓一块区域（比全窗便宜，且 diff 时不需要再切片）。
 * box 是「窗口本地坐标」；越界部分会被裁掉。
 * @returns {Promise<{width:number,height:number,rgba:Buffer,box:{x:number,y:number,w:number,h:number}}>}
 */
export function captureBox(win, box) {
  return onDisplay(() => readCaptureBox(win, box), true)
}

async function readCaptureBox(win, box) {
  const { X, root } = await connect()
  const screen = await call(X, 'GetGeometry', root)
  let ox = 0, oy = 0, ww = screen.width, wh = screen.height
  if (win) {
    const g = await call(X, 'GetGeometry', win)
    const tc = await call(X, 'TranslateCoordinates', win, root, 0, 0)
    ox = tc.destX; oy = tc.destY
    ww = Math.min(g.width, screen.width - ox); wh = Math.min(g.height, screen.height - oy)
  }
  const x = Math.max(0, -ox, Math.round(box.x))
  const y = Math.max(0, -oy, Math.round(box.y))
  const w = Math.min(ww, Math.round(box.x + box.w)) - x
  const h = Math.min(wh, Math.round(box.y + box.h)) - y
  if (w <= 0 || h <= 0) throw refusal('Capture region is outside the visible window.')
  const img = await call(X, 'GetImage', 2, root, ox + x, oy + y, w, h, 0xffffffff)
  return { width: w, height: h, rgba: xImageToRGBA(img.data, w, h), box: { x, y, w, h } }
}

/** 窗口尺寸，用于动作前校验坐标是否越界。 */
export function windowSize(wid) {
  return onDisplay(() => readWindowSize(wid), true)
}

async function readWindowSize(wid) {
  const { X } = await connect()
  const g = await call(X, 'GetGeometry', wid)
  return { width: g.width, height: g.height }
}
