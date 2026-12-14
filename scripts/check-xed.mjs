// Only under the private X server and bus created by isolated-cinnamon.sh.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from '../index.js'
import { listWindows, close } from '../lib/x11.js'

assert.ok(process.env.DISPLAY && process.env.DISPLAY === process.env.CUA_PRIVATE_DISPLAY)
const tools = {}
apply({ tools: { register(tool) { tools[tool.name] = tool } } })
const editor = spawn('xed', ['--standalone'], { stdio: 'ignore', env: { ...process.env, GTK_MODULES: 'gail:atk-bridge' } })
const done = once(editor, 'close').catch(() => {})
try {
  let win
  for (let i = 0; i < 80 && !win; i++) {
    await sleep(100)
    const candidates = (await listWindows()).filter(w => w.pid === editor.pid && w.app.toLowerCase() === 'xed')
    if (candidates.length === 1) win = candidates[0]
  }
  assert.ok(win, 'Private Xed window not found')
  const wid = win.wid
  async function observe(options) {
    const out = await tools.cua_linux_observe.execute({ wid, limit: 500, ...options })
    assert.ok(out.ok, out.result)
    return JSON.parse(out.result)
  }
  const short = await observe({ limit: 1 })
  assert.equal(short.truncated, true)
  const filters = { role: 'text', interactive: true }
  const view = await observe(filters)
  const editors = view.controls.filter(n => n.editable && n.showing && n.focused)
  assert.equal(editors.length, 1, 'Expected exactly one focused editor')
  const target = editors[0]
  assert.ok(target.bounds?.width > 0)
  assert.ok(!('text' in target))
  const args = { wid, snapshot: view.snapshot, element: target.id, text: '中文🙂' }
  const written = await tools.cua_linux_element.execute(args)
  assert.ok(written.ok, written.result)
  assert.match(written.result, /read-back matches/)
  const stale = await tools.cua_linux_element.execute(args)
  assert.equal(stale.ok, false)
  const after = await observe({ ...filters, textLimit: 2 })
  const result = after.controls.find(n => n.focused)
  assert.ok(result?.text === '中文' && result.textTruncated)
  console.log('PASS: Xed filtered snapshot, Unicode replacement, stale ID refusal and bounded read-back')
} finally {
  editor.kill()
  await done
  close()
}
