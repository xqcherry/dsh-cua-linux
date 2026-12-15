// Only under the private X server and bus created by isolated-cinnamon.sh.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from '../index.js'
import { call, connect, listWindows, close } from '../lib/x11.js'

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
  for (const options of [
    { condition: 'visible' }, { condition: 'focused' },
    { condition: 'editable', element: target.id, snapshot: view.snapshot },
  ]) {
    const out = await tools.cua_linux_wait.execute({ wid, ...options })
    assert.ok(out.ok, out.result)
  }
  console.log('PASS: read-only window, focus and editable waits retain the active snapshot')
  // Use a private sentinel owner, never read the user's clipboard.
  const { X, root } = await connect()
  const selection = await call(X, 'InternAtom', false, 'CLIPBOARD')
  const owner = () => call(X, 'GetSelectionOwner', selection)
  const sentinel = X.AllocID()
  await call(X, 'CreateWindow', sentinel, root, 0, 0, 1, 1, 0, 0, 0, 0, {})
  await call(X, 'SetSelectionOwner', sentinel, selection, 0)
  assert.equal(await owner(), sentinel)
  const written = await tools.cua_linux_element.execute(args)
  assert.ok(written.ok, written.result)
  assert.match(written.result, /read-back matches/)
  const stale = await tools.cua_linux_element.execute(args)
  assert.equal(stale.ok, false)
  const after = await observe({ ...filters, textLimit: 2 })
  const result = after.controls.find(n => n.focused)
  assert.ok(result?.text === '中文' && result.textTruncated)
  const insert = await tools.cua_linux_input.execute({
    wid, snapshot: after.snapshot, element: result.id, mode: 'insert', text: '追加🎨',
  })
  assert.ok(insert.ok, insert.result)
  assert.match(insert.result, /read-back matches/)
  const next = await observe({ ...filters, textLimit: 32 })
  const field = next.controls.find(n => n.focused)
  assert.ok(field.text.includes('追加🎨') && field.text.replace('追加🎨', '') === '中文🙂')
  const replace = await tools.cua_linux_input.execute({
    wid, snapshot: next.snapshot, element: field.id, mode: 'replace', text: '测试🌎',
  })
  assert.ok(replace.ok, replace.result)
  assert.match(replace.result, /read-back matches/)
  console.log('PASS: verified targeted insert and replace without clipboard')
  console.log('PASS: Xed filtered snapshot, Unicode replacement, stale ID refusal and bounded read-back')
  const paste = { wid, mode: 'insert', text: '追加🙂' }
  const input = args => tools.cua_linux_input.execute(args)
  assert.equal((await input(paste)).ok, false)
  assert.equal((await input({ ...paste, wid: sentinel, allowClipboard: true })).ok, false)
  assert.equal(await owner(), sentinel)
  const sent = await input({ ...paste, allowClipboard: true })
  assert.ok(sent.ok, sent.result)
  assert.ok((await owner()) !== sentinel)
  const final = await observe({ ...filters, textLimit: 32 })
  const value = final.controls.find(n => n.focused)?.text
  assert.ok(value?.includes(paste.text) && value.replace(paste.text, '') === '测试🌎')
  console.log('PASS: default and wrong target preserve clipboard owner; explicit paste read back once')
} finally {
  editor.kill()
  await done
  close()
}
