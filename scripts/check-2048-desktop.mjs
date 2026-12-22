// Only under the private X server and bus created by isolated-cinnamon.sh --2048.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { apply } from '../index.js'
import { listWindows, close } from '../lib/x11.js'

assert.ok(process.env.DISPLAY && process.env.DISPLAY === process.env.CUA_PRIVATE_DISPLAY)
const tools = {}
apply({ tools: { register(tool) { tools[tool.name] = tool } } })

const gameScript = fileURLToPath(new URL('./fixtures/gtk2048.py', import.meta.url))
let stderr = ''
const game = spawn('/usr/bin/python3', [gameScript], {
  stdio: ['ignore', 'ignore', 'pipe'],
  env: {
    ...process.env,
    GTK_MODULES: 'gail:atk-bridge',
    NO_AT_BRIDGE: '0',
    PYTHONUNBUFFERED: '1',
  },
})
game.stderr.setEncoding('utf8')
game.stderr.on('data', chunk => { stderr += chunk })
const done = once(game, 'close').catch(() => {})
try {
  let win
  for (let i = 0; i < 120 && !win; i++) {
    await sleep(100)
    const candidates = (await listWindows()).filter(entry => entry.pid === game.pid)
    if (candidates.length === 1) win = candidates[0]
  }
  assert.ok(win, `GTK 2048 window not found: ${stderr}`)
  assert.match(win.title, /2048/)
  const wid = win.wid

  async function observe(options = {}) {
    const out = await tools.cua_linux_observe.execute({ wid, limit: 500, ...options })
    assert.ok(out.ok, out.result)
    return JSON.parse(out.result)
  }

  async function waitForControl(name, timeoutMs = 8000) {
    const end = Date.now() + timeoutMs
    let lastError = null
    while (Date.now() < end) {
      try {
        const view = await observe({ name })
        const control = view.controls.find(entry => entry.name === name)
        if (control) return { view, control }
      } catch (error) {
        lastError = error
      }
      await sleep(150)
    }
    throw new Error(`control "${name}" not found: ${lastError?.message || stderr}`)
  }

  await waitForControl('玩家名')
  await waitForControl('自动保存')
  await waitForControl('开始游戏')
  assert.equal((await observe({ name: '游戏进行中' })).controls.length, 0)
  const beforeEntry = await observe({ name: '玩家名', textLimit: 64 })
  assert.equal(beforeEntry.controls.find(entry => entry.name === '玩家名')?.text, '')
  assert.equal((await observe({ name: '自动保存' })).controls[0]?.checked, false)

  const preview = await tools.cua_linux_flow.execute({
    op: 'apply', wid,
    fields: [['玩家名', 'Cherry']],
    enable: ['自动保存'],
    submit: '开始游戏',
    until: '游戏进行中',
  })
  assert.ok(preview.ok, preview.result)
  const previewResult = JSON.parse(preview.result)
  assert.equal(previewResult.status, 'preview')
  assert.equal(previewResult.dispatched, 0)
  assert.equal((await observe({ name: '玩家名', textLimit: 64 })).controls[0]?.text, '')
  assert.equal((await observe({ name: '自动保存' })).controls[0]?.checked, false)
  assert.equal((await observe({ name: '游戏进行中' })).controls.length, 0)
  console.log('PASS: real desktop 2048 preview validates and dispatches no input')

  const applied = await tools.cua_linux_flow.execute({
    op: 'apply', wid, mode: 'execute',
    fields: [['玩家名', 'Cherry']],
    enable: ['自动保存'],
    submit: '开始游戏',
    until: '游戏进行中',
  })
  assert.ok(applied.ok, applied.result)
  const appliedResult = JSON.parse(applied.result)
  assert.equal(appliedResult.status, 'verified')
  assert.equal(appliedResult.completed, 3)
  assert.equal(appliedResult.dispatched, 3)
  assert.equal(appliedResult.verified, 3)
  assert.equal(appliedResult.failedStep, null)
  assert.deepEqual(appliedResult.steps.map(step => step.status), ['verified', 'verified', 'verified'])
  assert.equal((await observe({ name: '玩家名', textLimit: 64 })).controls[0]?.text, 'Cherry')
  assert.equal((await observe({ name: '自动保存' })).controls[0]?.checked, true)
  assert.ok((await observe({ name: '游戏进行中' })).controls.some(control => control.name === '游戏进行中'))
  console.log('PASS: real desktop 2048 form, checkbox and start evidence verified')

  const played = await tools.cua_linux_flow.execute({
    op: 'act', wid, mode: 'execute', timeoutMs: 10000,
    steps: [
      { op: 'click', name: '向左' },
      { op: 'wait', name: '移动次数 1', condition: 'showing', expected: true, timeoutMs: 3000 },
      { op: 'click', name: '向右' },
      { op: 'wait', name: '移动次数 2', condition: 'showing', expected: true, timeoutMs: 3000 },
    ],
  })
  assert.ok(played.ok, played.result)
  const playedResult = JSON.parse(played.result)
  assert.equal(playedResult.status, 'dispatched')
  assert.equal(playedResult.completed, 4)
  assert.equal(playedResult.dispatched, 2)
  assert.equal(playedResult.verified, 2)
  assert.deepEqual(playedResult.steps.map(step => step.status), ['dispatched', 'verified', 'dispatched', 'verified'])
  assert.ok((await observe({ name: '移动次数 2' })).controls.length > 0)
  const boardView = await observe({ name: '棋盘' })
  const board = boardView.controls.find(control => control.name.startsWith('棋盘 '))
  assert.ok(board, 'board summary control missing')
  const values = board.name.replace('棋盘 ', '').split(',').map(Number)
  assert.equal(values.length, 16)
  assert.ok(values.filter(value => value > 0).length >= 2)
  console.log('PASS: real desktop 2048 moves and state waits verified')
} finally {
  game.kill()
  await done
  close()
}
