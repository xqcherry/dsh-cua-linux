// Explicit opt-in: CUA_CHROME=/path/to/chrome node scripts/check-2048-flow.mjs
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from '../index.js'
import { Cdp, launch, waitReady } from '../lib/cdp.js'

assert.ok(process.env.CUA_CHROME, 'Set CUA_CHROME to a Chromium executable')
const pageUrl = new URL('./fixtures/2048.html?seed=2048', import.meta.url).href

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
  await c.navigate(pageUrl)
  const targetId = c.target.id
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  const flow = (args, exec) => tools.cua_browser_flow.execute({
    targetId, port: c.port, ...args,
  }, exec)
  const snapshot = () => c.evaluate('window.__game.snapshot()')
  const initial = await snapshot()
  assert.equal(initial.moves, 0)
  assert.ok(initial.board.some(value => value === 2) && initial.board.some(value => value === 4))

  const preview = await flow({
    steps: [
      { op: 'click', selector: '#new-game' },
      { op: 'key', key: 'ArrowLeft' },
      { op: 'expect', selector: '#moves', text: '1' },
    ],
  })
  assert.ok(preview.ok, preview.result)
  const previewResult = JSON.parse(preview.result)
  assert.equal(previewResult.status, 'preview')
  assert.equal(previewResult.dispatched, 0)
  assert.deepEqual(await snapshot(), initial)
  console.log('PASS: real 2048 preview plan dispatches no input')

  const played = await flow({
    mode: 'execute',
    steps: [
      { op: 'click', selector: '#new-game' },
      { op: 'key', key: 'ArrowLeft' },
      { op: 'expect', selector: '#moves', text: '1', timeoutMs: 2000 },
      { op: 'key', key: 'ArrowRight' },
      { op: 'expect', selector: '#moves', text: '2', timeoutMs: 2000 },
    ],
  })
  assert.ok(played.ok, played.result)
  const playedResult = JSON.parse(played.result)
  assert.equal(playedResult.status, 'verified')
  assert.equal(playedResult.completed, 5)
  assert.equal(playedResult.dispatched, 3)
  assert.equal(playedResult.verified, 2)
  const afterPlay = await snapshot()
  assert.equal(afterPlay.moves, 2)
  assert.equal(afterPlay.status, '移动 2')
  assert.deepEqual(afterPlay.board, await c.evaluate(
    "(() => Array.from(document.querySelectorAll('#board .cell')).map(cell => Number(cell.dataset.value)))()",
  ))
  assert.equal(await c.evaluate("document.querySelector('#moves').innerText.trim()"), '2')
  assert.equal(await c.evaluate("document.querySelector('#status').innerText.trim()"), '移动 2')
  console.log('PASS: real 2048 keys move, merge/spawn state updates and expect verifies DOM')

  await c.evaluate(`window.__inputEvents = 0;
    window.addEventListener('mousedown', () => window.__inputEvents++, true)`)
  const duplicate = await flow({
    mode: 'execute',
    steps: [{ op: 'click', selector: '.cell' }],
  })
  assert.equal(duplicate.ok, false)
  const duplicateResult = JSON.parse(duplicate.result)
  assert.equal(duplicateResult.status, 'refused')
  assert.equal(duplicateResult.dispatched, 0)
  assert.match(duplicateResult.failedStep.reason, /AMBIGUOUS_ELEMENT/)
  assert.equal(await c.evaluate('window.__inputEvents'), 0)
  assert.deepEqual(await snapshot(), afterPlay)
  console.log('PASS: duplicate 2048 cells refuse before pointer input')

  const observed = await tools.cua_browser_observe.execute({ targetId, port: c.port })
  assert.ok(observed.ok, observed.result)
  const { controls } = JSON.parse(observed.result)
  const newGameButton = controls.find(control => control.role === 'button' && control.name === '新游戏')
  assert.ok(newGameButton?.ref, 'new-game button ref missing')
  const byRef = await flow({
    mode: 'execute',
    steps: [
      { op: 'click', ref: newGameButton.ref },
      { op: 'key', key: 'ArrowUp' },
      { op: 'expect', selector: '#moves', text: '1', timeoutMs: 2000 },
    ],
  })
  assert.ok(byRef.ok, byRef.result)
  const byRefResult = JSON.parse(byRef.result)
  assert.equal(byRefResult.status, 'verified')
  assert.equal((await snapshot()).moves, 1)
  console.log('PASS: real 2048 semantic ref click, arrow key and expect verify')

  const navigated = await tools.cua_browser_goto.execute({
    targetId, port: c.port, url: pageUrl,
  })
  assert.equal(navigated.ok, true, navigated.result)
  const stale = await flow({
    mode: 'execute',
    steps: [{ op: 'click', ref: newGameButton.ref }],
  })
  assert.equal(stale.ok, false)
  const staleResult = JSON.parse(stale.result)
  assert.equal(staleResult.dispatched, 0)
  assert.match(staleResult.failedStep.reason, /STALE_REF/)
  assert.equal((await snapshot()).moves, 0)
  console.log('PASS: real navigation invalidates the 2048 ref before input')
} finally {
  c?.close()
  child.kill()
  await done
  for (let i = 0; i < 50 && await stat(profile).catch(() => null); i++) await sleep(50)
  await assert.rejects(stat(profile), { code: 'ENOENT' })
}
