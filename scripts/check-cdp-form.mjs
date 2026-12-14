// Explicit opt-in: CUA_CHROME=/path/to/chrome node scripts/check-cdp-form.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Cdp } from '../lib/cdp.js'

assert.ok(process.env.CUA_CHROME, 'Set CUA_CHROME to a Chromium executable')
const profile = await mkdtemp(join(tmpdir(), 'cua-form-'))
const child = spawn(process.env.CUA_CHROME, [
  '--headless', '--disable-background-networking', '--no-first-run',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { stdio: ['ignore', 'ignore', 'inherit'] })
const done = once(child, 'close').catch(() => {})
let c
try {
  for (let i = 0; i < 100 && child.exitCode === null && !child.signalCode; i++) {
    const port = parseInt(await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => ''), 10)
    if (port) { c = new Cdp(port); break }
    await sleep(100)
  }
  assert.ok(c, 'No private browser endpoint')
  await c.attach()
  const html = `<input id="normal" value="old"><input readonly id="locked">
    <input id="redirect" onfocus="document.querySelector('#other').focus()"><input id="other">
    <button disabled id="disabled">Disabled</button>
    <div style="position:relative"><button id="covered">Covered</button>
      <div style="position:absolute;inset:0"></div></div>
    <button style="margin-top:1800px" id="good"><span>Good</span></button>
    <script>window.clicks=[]; document.onclick=e=>clicks.push(e.target.closest('button')?.id)</script>`
  await c.navigate('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  const send = c.send.bind(c)
  const events = []
  c.send = (method, params) => {
    if (method.startsWith('Input.')) events.push(method)
    return send(method, params)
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
  console.log('PASS: Unicode replacement, scrolled child hit, five refusals with zero input events')
} finally {
  c?.close()
  child.kill()
  await done
  await rm(profile, { recursive: true, force: true })
}
