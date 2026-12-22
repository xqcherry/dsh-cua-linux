import { markDispatch, refusal } from './receipt.js'
/**
 * cdp.js —— Chromium DevTools Protocol 客户端（零依赖：node 内置 fetch + WebSocket）
 *
 * 为什么浏览器必须走这条路：
 *   像素通道                    CDP 通道
 *   ───────────────            ────────────────────────
 *   要置顶、要焦点              不需要，窗口最小化/被遮挡都行
 *   中文要靠剪贴板              Input.insertText 直接插任意 Unicode
 *   定位靠坐标/OCR             CSS selector，精确
 *   一次操作 ~500ms            一次往返 ~5-20ms
 *
 * 前提：目标 Chromium 启动时带 --remote-debugging-port=PORT。
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

// Serialized into the main document. Keep the same node through scroll and focus.
function prepareElement(selector, fill) {
  const matches = selector === null ? [this] : document.querySelectorAll(selector)
  if (!matches.length) return { error: 'ELEMENT_NOT_FOUND' }
  if (matches.length !== 1) return { error: 'AMBIGUOUS_ELEMENT' }
  const el = matches[0]
  if (!(el instanceof Element) || !el.isConnected || el.ownerDocument !== document) return { error: 'STALE_REF' }

  function inspect() {
    if (!el.isConnected || el.ownerDocument !== document) return { error: 'STALE_REF' }
    const current = selector === null ? [el] : document.querySelectorAll(selector)
    if (current.length !== 1 || current[0] !== el) return { error: 'ELEMENT_CHANGED' }
    if (el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]')) return { error: 'DISABLED' }
    if (fill && (el.readOnly || el.matches('[aria-readonly="true"]') ||
        !(el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement &&
          ['text', 'search', 'url', 'tel', 'email', 'password', 'number'].includes(el.type))))) {
      return { error: 'NOT_EDITABLE' }
    }
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
      return { error: 'NOT_VISIBLE' }
    }
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    if (!el.contains(document.elementFromPoint(x, y))) return { error: 'OBSCURED' }
    return { x, y }
  }

  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  const point = inspect()
  if (point.error || !fill) return point
  el.focus({ preventScroll: true })
  if (document.activeElement !== el) return { error: 'FOCUS_CHANGED' }
  el.select()
  if (document.activeElement !== el) return { error: 'FOCUS_CHANGED' }
  return inspect()
}

/** 探测某个端口上是否有可用的 DevTools 端点。 */
export async function inspectPort(port, timeoutMs = 800, signal) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'unavailable'
  const timeout = AbortSignal.timeout(timeoutMs)
  const ctrl = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl, redirect: 'manual' })
    if (!res.ok) {
      await res.body?.cancel()
      return 'unavailable'
    }
    const version = await res.json()
    const ws = URL.parse(version?.webSocketDebuggerUrl)
    return typeof version?.Browser === 'string' && version.Browser.length > 0 &&
      /^\d+\.\d+$/.test(version['Protocol-Version']) &&
      ws?.protocol === 'ws:' && ws.pathname.startsWith('/devtools/browser/')
      ? 'available' : 'unavailable'
  } catch (error) {
    signal?.throwIfAborted()
    if (error.cause?.code === 'ECONNREFUSED') return 'closed'
    return timeout.aborted ? 'unknown' : 'unavailable'
  }
}

export async function debugPortStatus(port, timeoutMs, signal) {
  const state = await inspectPort(port, timeoutMs, signal)
  return state === 'closed' ? 'unavailable' : state
}

export async function hasDebugPort(port, timeoutMs, signal) {
  return await debugPortStatus(port, timeoutMs, signal) === 'available'
}

function browserExecutable(override = process.env.CUA_CHROME) {
  const names = override ? [override] : [
    'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
    'microsoft-edge', 'microsoft-edge-stable', 'brave-browser',
  ]
  const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean)
  for (const name of names) {
    const candidates = name.includes('/') ? [resolve(name)] : dirs.map(dir => resolve(dir, name))
    for (const file of candidates) {
      try {
        accessSync(file, constants.X_OK)
        if (statSync(file).isFile()) return file
      } catch { /* try the next executable */ }
    }
  }
  throw refusal('Browser executable not found. Set CUA_CHROME to an executable Chromium path.')
}

/** Start one browser. Only directories created by this call are disposable. */
export async function launch({ port = 9222, url = 'about:blank', profileDir, headless = false, bin, signal } = {}) {
  signal?.throwIfAborted()
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !URL.canParse(url) || url.startsWith('-')) {
    throw refusal('Invalid Chromium port or startup URL.')
  }
  const exe = browserExecutable(bin)
  const profile = profileDir || await mkdtemp(join(tmpdir(), 'cua-chrome-'))
  if (profileDir) await mkdir(profile, { recursive: true, mode: 0o700 })
  const cleanup = async () => {
    if (!profileDir) await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
  const args = [
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--window-size=1280,900',
  ]
  if (headless) args.push('--headless=new')
  args.push(url)
  try {
    signal?.throwIfAborted()
    const proc = spawn(exe, args, { detached: true, stdio: 'ignore' })
    await once(proc, 'spawn')
    markDispatch()
    proc.profileDir = profile
    proc.once('exit', cleanup)
    proc.unref()
    return proc
  } catch (error) {
    await cleanup()
    throw error
  }
}

/** Stop polling immediately on child exit, timeout or host cancellation. */
export async function waitReady(port, timeoutMs = 20000, signal, proc) {
  const stop = new AbortController()
  const waiting = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  const exit = (code, reason) => stop.abort(new Error(`Chromium exited before readiness: ${reason ?? code}`))
  const timer = setTimeout(() => stop.abort(new Error(`DevTools port ${port} timed out after ${timeoutMs}ms`)), timeoutMs)
  proc?.once('exit', exit)
  try {
    if (proc && (proc.exitCode !== null || proc.signalCode !== null)) exit(proc.exitCode, proc.signalCode)
    waiting.throwIfAborted()
    while (!(await hasDebugPort(port, 800, waiting))) {
      await sleep(250, undefined, { signal: waiting })
    }
    waiting.throwIfAborted()
    return true
  } catch (error) {
    waiting.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    proc?.off('exit', exit)
  }
}

/** 一条到某个 page target 的 CDP 会话。 */
export class Cdp {
  constructor(port = 9222, timeoutMs = 10000, signal) {
    this.signal = signal
    this.port = port
    this.timeoutMs = timeoutMs
    this.ws = null
    this.closed = false
    this.seq = 0
    this.pending = new Map()
    this.target = null
  }

  async listTabs() {
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout
    const res = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal, redirect: 'error' })
    if (!res.ok) throw new Error(`/json/list 返回 ${res.status}`)
    const all = await res.json()
    return all.filter((t) => t.type === 'page')
  }

  /** 先唯一确定页面，再建连。显式 ID 失效时绝不改用 URL。 */
  async attach(urlSubstr = null, targetId) {
    let tabs = await this.listTabs()
    const retry = '请重新调用 cua_browser_pages，确认目标后传入 targetId。'
    if (targetId !== undefined) {
      tabs = tabs.filter((t) => t.id && t.id === targetId)
      if (!tabs.length) throw refusal(`TARGET_CLOSED: 指定页面已关闭或 ID 无效。${retry}`)
    } else if (urlSubstr) {
      const needle = urlSubstr.toLowerCase()
      tabs = tabs.filter((t) => (t.url || '').toLowerCase().includes(needle))
    }
    if (!tabs.length) throw refusal(`TAB_NOT_FOUND: 未找到匹配的页面。${retry}`)
    if (tabs.length > 1) throw refusal(`AMBIGUOUS_TAB: 匹配到 ${tabs.length} 个页面。${retry}`)
    this.target = tabs[0]
    await this._open(this.target.webSocketDebuggerUrl)
    for (const domain of ['Page', 'Runtime', 'DOM']) {
      await this.send(`${domain}.enable`)
    }
    return this.target
  }

  _open(wsUrl) {
    const signal = this.signal
    signal?.throwIfAborted()
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl)
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      const fail = (error) => {
        cleanup()
        ws.removeEventListener('open', opened)
        reject(error)
        ws.close()
      }
      const abort = () => fail(signal.reason)
      const timer = setTimeout(() => fail(new Error('WebSocket 连接超时')), this.timeoutMs)
      signal?.addEventListener('abort', abort, { once: true })
      const opened = () => {
        cleanup()
        this.ws = ws
        ws.addEventListener('message', (ev) => this._onMessage(ev))
        ws.addEventListener('close', () => {
          this.closed = true
          for (const [, p] of this.pending) p.reject(new Error('CDP 连接已关闭'))
          this.pending.clear()
        })
        resolve()
      }
      ws.addEventListener('open', opened)
      ws.addEventListener('error', (ev) => {
        cleanup()
        reject(new Error(`WebSocket 连接失败：${ev.message || ''}`))
      })
    })
  }

  _onMessage(ev) {
    let msg
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
    } catch {
      return
    }
    if (msg.id != null && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id)
      if (msg.error) reject(new Error(`${msg.method || 'CDP'} 失败: ${msg.error.message}`))
      else resolve(msg.result || {})
    }
    // 其余是事件推送，M2 不需要
  }

  send(method, params = {}, { release = false, onSent } = {}) {
    const signal = release ? undefined : this.signal
    signal?.throwIfAborted()
    if (this.closed) throw new Error('CDP 连接已关闭')
    if (!this.ws) throw new Error('未 attach')
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        this.pending.delete(id)
        fn(value)
      }
      const abort = () => finish(reject, signal.reason)
      const timer = setTimeout(() => finish(reject, new Error(`${method} 超时 ${this.timeoutMs}ms`)), this.timeoutMs)
      this.pending.set(id, {
        resolve: value => finish(resolve, value),
        reject: error => finish(reject, error),
      })
      signal?.addEventListener('abort', abort, { once: true })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
        if (method === 'Page.navigate' || method.startsWith('Input.')) markDispatch()
        onSent?.()
      } catch (error) {
        finish(reject, error)
      }
    })
  }

  delay(ms) {
    return sleep(ms, undefined, { signal: this.signal })
  }

  close() {
    try { this.ws?.close() } catch { /* ignore */ }
    this.ws = null
    this.closed = true
  }

  // ---------------- 高层封装 ----------------

  async navigate(url, { wait = true, timeoutMs = 15000 } = {}) {
    const response = await this.send('Page.navigate', { url })
    if (!wait) return response
    if (response.errorText) throw new Error(`Navigation failed: ${response.errorText}`)
    await this.delay(300)
    await this.waitFor("document.readyState === 'complete'", timeoutMs)
  }

  async evaluate(expression, { awaitPromise = false } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise, userGesture: true,
    })
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error(`JS 异常: ${d.text} ${d.exception?.description || ''}`.trim())
    }
    return r.result?.value
  }

  async waitFor(expression, timeoutMs = 10000, intervalMs = 120) {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      try {
        if (await this.evaluate(expression)) return true
      } catch { /* 页面跳转中会短暂报错 */ }
      await this.delay(intervalMs)
    }
    throw new Error(`等待条件超时: ${expression}`)
  }

  waitForSelector(selector, timeoutMs) {
    return this.waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, timeoutMs)
  }

  /**
   * 等元素**真正可见**（有布局尺寸），而不是「DOM 里存在」。
   * ⚠️ 只等 selector 命中会在 DOM 已解析、还没绘制时截到空白页——Bing 上就复现过。
   */
  waitVisible(selector, timeoutMs = 10000) {
    return this.waitFor(
      `(() => { const e = document.querySelector(${JSON.stringify(selector)});
        if (!e) return false; const r = e.getBoundingClientRect();
        return r.height > 0 && r.width > 0; })()`, timeoutMs)
  }

  /** 聚焦元素（不改值）。 */
  async focus(selector) {
    const okFocus = await this.evaluate(
      `(() => { const e = document.querySelector(${JSON.stringify(selector)});
        if (!e) return false; e.scrollIntoView({block:'center'}); e.focus(); return true; })()`)
    if (!okFocus) throw new Error(`找不到元素: ${selector}`)
  }

  async onElement(target, fn, ...args) {
    if (typeof target === 'string') {
      return this.evaluate(`(${fn})(${[target, ...args].map(value => JSON.stringify(value)).join(',')})`)
    }
    const reply = await this.send('Runtime.callFunctionOn', {
      objectId: target.objectId, functionDeclaration: fn.toString(),
      arguments: [null, ...args].map(value => ({ value })), returnByValue: true, userGesture: true,
    })
    if (reply.exceptionDetails) throw refusal('STALE_REF: run cua_browser_observe again.')
    return reply.result?.value
  }

  async readField(target) {
    return this.onElement(target, function (selector) {
      const matches = selector === null ? [this] : document.querySelectorAll(selector)
      const el = matches[0]
      return matches.length === 1 && el?.isConnected && el.ownerDocument === document ? el.value : null
    })
  }

  async prepare(selector, fill = false) {
    const point = await this.onElement(selector, prepareElement, fill)
    if (point?.error) throw refusal(`${point.error}: 请重新观察页面，未派发输入。`)
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) throw new Error('ELEMENT_CHANGED')
    return point
  }

  async fill(selector, text) {
    await this.prepare(selector, true)
    await this.send('Input.insertText', { text: String(text) })
  }

  /** 按键：Enter / Tab / Escape / Backspace / ArrowDown 等。 */
  async press(key) {
    const table = {
      Enter: [13, 'Enter'], Tab: [9, 'Tab'], Escape: [27, 'Escape'],
      Backspace: [8, 'Backspace'], ArrowDown: [40, 'ArrowDown'], ArrowUp: [38, 'ArrowUp'],
      ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
    }
    const [vk, code] = table[key] || [0, key]
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }
    const char = key === 'Enter' ? { ...base, type: 'char', text: '\r' } : null
    await this.pairedInput('Input.dispatchKeyEvent', base, 'keyDown', 'keyUp', char)
  }

  // Mark as held at socket dispatch, not at acknowledgement: abort can race the reply.
  async pairedInput(method, base, down, up, intermediate) {
    let held = false
    try {
      await this.send(method, { ...base, type: down }, { onSent: () => { held = true } })
      if (intermediate) await this.send(method, intermediate)
    } finally {
      if (held) await this.send(method, { ...base, type: up }, { release: true })
    }
    this.signal?.throwIfAborted()
  }

  /**
   * 真实鼠标点击（不是 el.click()）：触发 pointerdown/mousedown/up，行为接近人手。
   * 坐标是视口坐标，和窗口在屏幕哪里、有没有被遮挡无关。
   */
  async click(selector) {
    const box = await this.prepare(selector)
    const base = { x: box.x, y: box.y, button: 'left', clickCount: 1 }
    await this.pairedInput('Input.dispatchMouseEvent', base, 'mousePressed', 'mouseReleased')
  }

  /**
   * 等页面「静默」：readyState=complete 且 body 文本长度连续两次一致。
   * ⚠️ 只等 selector 出现是不够的——点提交后页面会开始一次导航，
   *    旧文档里的 selector 可能仍然命中，于是你截到的是导航后的空白新页。
   */
  async settle({ timeoutMs = 10000, quietMs = 250, needStable = 2 } = {}) {
    const end = Date.now() + timeoutMs
    let last = -1
    let stable = 0
    while (Date.now() < end) {
      try {
        const st = await this.evaluate(
          "({ rs: document.readyState, len: document.body ? document.body.innerText.length : -1 })")
        if (st.rs === 'complete' && st.len >= 0 && st.len === last) stable++
        else stable = 0
        last = st.len
        if (stable >= needStable) return true
      } catch {
        stable = 0   // 导航中执行上下文会被销毁，属正常
      }
      await this.delay(quietMs)
    }
    return false
  }

  /** 装 MutationObserver 计数器（动作前调用），配合 watchRead 判断动作是否真的产生了变化。 */
  async watchBegin() {
    const { WATCH_BEGIN } = await import('./verify.js')
    return this.evaluate(WATCH_BEGIN)
  }

  /** 读突变数与 URL 变化（动作后调用）。 */
  async watchRead() {
    const { WATCH_READ } = await import('./verify.js')
    return this.evaluate(WATCH_READ)
  }

  async documentIdentity() {
    const { frameTree } = await this.send('Page.getFrameTree')
    const { id, loaderId } = frameTree.frame
    if (!id || !loaderId) {
      throw refusal('STALE_REF: run cua_browser_observe again before acting.')
    }
    return { id, loaderId }
  }

  // Bounded, cancellable wait after an input. DOM mutations/URL changes or an
  // explicit page condition end the wait early; otherwise the original budget
  // is kept. This never re-dispatches the input on timeout.
  async watchWait({ timeoutMs = 350, intervalMs = 50, condition = null } = {}) {
    const end = Date.now() + timeoutMs
    let state = null
    for (;;) {
      this.signal?.throwIfAborted()
      try {
        state = await this.watchRead()
        if (condition) {
          if (await this.evaluate(condition)) return { state, matched: true, timedOut: false }
        } else if (state && (state.urlChanged || (state.mutations || 0) > 0)) {
          return { state, matched: true, timedOut: false }
        }
      } catch (error) {
        if (this.signal?.aborted || this.closed) throw error
        state = null
      }
      const remaining = end - Date.now()
      if (remaining <= 0) return { state, matched: false, timedOut: true }
      await this.delay(Math.min(intervalMs, remaining))
    }
  }

  /** 取文本：selector 为空取 body。 */
  async text(selector = 'body') {
    const t = await this.evaluate(
      `(() => { const e = document.querySelector(${JSON.stringify(selector)});
        return e ? e.innerText : null; })()`)
    return t || ''
  }

  /** 截图（返回 PNG Buffer）。渲染管线直接出图，不依赖窗口是否可见。 */
  async screenshot() {
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    return Buffer.from(r.data, 'base64')
  }
}
