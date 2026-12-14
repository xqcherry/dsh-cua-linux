import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { apply } from '../index.js'
import { Cdp, launch, waitReady } from '../lib/cdp.js'

async function local(t, respond) {
  const server = createServer(respond)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return server.address().port
}

test('page list timeout also bounds a stalled body', async t => {
  const port = await local(t, (_, res) => {
    res.write('[')
    setTimeout(() => res.end(']'), 300).unref()
  })
  await assert.rejects(new Cdp(port, 40).listTabs(), /timeout|timed out/i)
})

test('launch distinguishes browser reuse from occupied ports without spawning', async t => {
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } } })
  let ready = true
  const port = await local(t, (_, res) => {
    res.end(ready ? JSON.stringify({
      Browser: 'Test', 'Protocol-Version': '1.3', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/id',
    }) : 'not CDP')
  })
  const run = () => tools.cua_browser_launch.execute({ port })
  const first = await run()
  assert.equal(first.ok, true)
  assert.match(first.result, /reusing/)
  ready = false
  const next = await run()
  assert.equal(next.ok, false)
  assert.match(next.result, /PORT_IN_USE/)
})

test('PATH discovery, private profiles, override and early exit', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'cua-launch-test-'))
  const original = process.env
  process.env = { ...original, PATH: parent, TMPDIR: parent }
  delete process.env.CUA_CHROME
  t.after(async () => { process.env = original; await rm(parent, { recursive: true, force: true }) })
  const bin = join(parent, 'chromium')
  await writeFile(bin, '#!/bin/sh\n/bin/sleep 0.15\nexit 7\n', { mode: 0o700 })
  const port = await local(t, () => {})
  const child = await launch({ port })
  const second = await launch({ port })
  const closed = once(second, 'close')
  assert.notEqual(child.profileDir, second.profileDir)
  assert.equal((await stat(child.profileDir)).mode & 0o777, 0o700)
  await assert.rejects(waitReady(port, 2000, undefined, child), /exited.*7/)
  await closed
  process.env.CUA_CHROME = join(parent, 'missing')
  await assert.rejects(launch({ port }), /CUA_CHROME/)
  await writeFile(bin, '#!/nonexistent-interpreter\n', { mode: 0o700 })
  await assert.rejects(launch({ port, bin }), /ENOENT/)
})
