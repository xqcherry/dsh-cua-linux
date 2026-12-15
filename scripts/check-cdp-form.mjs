// Explicit opt-in: CUA_CHROME=/path/to/chrome node scripts/check-cdp-form.mjs
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from '../index.js'
import { Cdp, launch, waitReady } from '../lib/cdp.js'

assert.ok(process.env.CUA_CHROME, 'Set CUA_CHROME to a Chromium executable')
const child = await launch({ port: 0, headless: true })
child.ref()
const profile = child.profileDir
const done = once(child, 'close').catch(() => {})
let c
try {
  for (let i = 0; i < 100 && child.exitCode === null && !child.signalCode; i++) {
    const port = parseInt(await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => ''), 10)
    if (port) { c = new Cdp(port); break }
    await sleep(100)
  }
  assert.ok(c, 'No private browser endpoint')
  assert.equal((await stat(profile)).mode & 0o777, 0o700)
  await waitReady(c.port, 5000, undefined, child)
  await c.attach()
  const html = `<input id="normal" aria-label="Subject" value="old"><input readonly id="locked">
    <input id="redirect" onfocus="document.querySelector('#other').focus()"><input id="other">
    <button disabled id="disabled">Disabled</button>
    <div style="position:relative"><button id="covered">Covered</button>
      <div style="position:absolute;inset:0"></div></div>
    <button style="margin-top:1800px" id="good"><span>Good</span></button>
    <script>window.clicks=[]; document.onclick=e=>clicks.push(e.target.closest('button')?.id)</script>`
  await c.navigate('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  // A background headless document can change activeElement without firing onfocus.
  await c.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  assert.equal(await c.evaluate('document.hasFocus()'), true)
  const send = c.send.bind(c)
  const events = []
  c.send = (method, params, options) => {
    if (method.startsWith('Input.')) events.push(method)
    return send(method, params, options)
  }
  await assert.rejects(c.click('#covered'), /OBSCURED/)
  await assert.rejects(c.click('button'), /AMBIGUOUS_ELEMENT/)
  await assert.rejects(c.click('#disabled'), /DISABLED/)
  await assert.rejects(c.fill('#locked', 'test'), /NOT_EDITABLE/)
  await assert.rejects(c.fill('#redirect', 'test'), /FOCUS_CHANGED/)
  assert.deepEqual(events, [])
  await c.fill('#normal', '中文🙂')
  assert.equal(await c.evaluate('normal.value === "中文🙂" && !other.value && !locked.value'), true)
  await c.click('#good')
  assert.deepEqual(await c.evaluate('clicks'), ['good'])
  await c.evaluate(`window.keys = []; document.onkeydown = document.onkeyup =
    document.onkeypress = event => keys.push(event.type)`)
  const controller = new AbortController()
  const input = new Cdp(c.port, 2000, controller.signal)
  try {
    await input.attach(null, c.target.id)
    const dispatch = input.ws.send.bind(input.ws)
    input.ws.send = data => {
      dispatch(data)
      if (JSON.parse(data).params.type === 'keyDown') controller.abort()
    }
    await assert.rejects(input.press('Enter'), /abort/i)
    assert.deepEqual(await c.evaluate('keys'), ['keydown', 'keyup'])
  } finally {
    input.close()
  }
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  const reuse = await tools.cua_browser_launch.execute({ port: c.port, url: 'about:blank' })
  assert.ok(reuse.ok && reuse.result.includes('reusing'))
  assert.equal(await c.evaluate('normal.value === "中文🙂"'), true)
  console.log('PASS: private browser launched; existing endpoint reused without navigation')
  const observed = await tools.cua_browser_observe.execute({ targetId: c.target.id, port: c.port })
  assert.ok(observed.ok, observed.result)
  assert.doesNotMatch(observed.result, /中文/)
  const { controls } = JSON.parse(observed.result)
  const field = controls.find(n => n.role === 'textbox' && n.name === 'Subject')
  const button = controls.find(n => n.role === 'button' && n.name === 'Good')
  assert.ok(field?.ref && button?.ref)
  const fill = await tools.cua_browser_fill.execute({ ref: field.ref, text: '语义🙂' })
  assert.ok(fill.ok, fill.result)
  assert.equal(await c.evaluate('normal.value === "语义🙂"'), true)
  const click = await tools.cua_browser_click.execute({ ref: button.ref })
  assert.ok(click.ok, click.result)
  assert.deepEqual(await c.evaluate('clicks'), ['good', 'good'])
  await c.evaluate('normal.replaceWith(normal.cloneNode(true))')
  const replaced = await tools.cua_browser_fill.execute({ ref: field.ref, text: 'not sent' })
  assert.equal(replaced.ok, false)
  assert.match(replaced.result, /STALE_REF/)
  assert.equal(await c.evaluate('normal.value === "语义🙂"'), true)
  const navigation = await tools.cua_browser_goto.execute({
    targetId: c.target.id, port: c.port, url: 'about:blank',
  })
  assert.equal(navigation.ok, true, navigation.result)
  assert.match(navigation.result, /Landed on: about:blank/)
  const stale = await tools.cua_browser_click.execute({ ref: button.ref })
  assert.equal(stale.ok, false)
  assert.match(stale.result, /STALE_REF/)
  console.log('PASS: semantic fill and click, stale references rejected after replacement and navigation')
  console.log('PASS: registered goto confirmed blank destination')
  console.log('PASS: cancellation after keyDown releases Enter without char')
  console.log('PASS: Unicode replacement, scrolled child hit, five refusals with zero input events')
} finally {
  c?.close()
  child.kill()
  await done
  for (let i = 0; i < 50 && await stat(profile).catch(() => null); i++) await sleep(50)
  await assert.rejects(stat(profile), { code: 'ENOENT' })
}
