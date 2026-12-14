import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { call, connect, close, listWindows, screenshot, requireInput } from '../lib/x11.js'

assert.ok(process.env.DISPLAY && process.env.CUA_PRIVATE_DISPLAY === process.env.DISPLAY)
try {
  const { X, root } = await connect()
  assert.equal((await call(X, 'QueryExtension', 'XTEST')).present, 0)
  await assert.rejects(requireInput())
  assert.ok(Array.isArray(await listWindows()))
  assert.equal((await screenshot()).width, 1024)
  execFileSync('xrandr', ['--output', 'screen', '--off', '--fb', '800x600'])
  const shot = await screenshot()
  assert.equal(shot.width, 800)
  assert.equal(shot.height, 600)
  assert.equal((await connect()).root, root)
  console.log('PASS: XTEST disabled; reads and live 1024x768 -> 800x600 capture')
} finally { close() }
