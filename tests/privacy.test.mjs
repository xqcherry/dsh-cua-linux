import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, stat, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../index.js'
import { Cdp } from '../lib/cdp.js'

function setup(t, services = {}) {
  const tools = {}
  apply({ tools: { register(tool) { tools[tool.name] = tool } }, get: key => services[key] })
  t.mock.method(Cdp.prototype, 'attach', async () => {})
  return tools
}

test('type and fill never echo rejected characters, input or read-back', async t => {
  const tools = setup(t)
  const typed = await tools.cua_linux_type.execute({ text: '密' })
  assert.equal(typed.ok, false)
  assert.doesNotMatch(typed.result, /密/)
  const text = 'private-input'
  let value = text
  t.mock.method(Cdp.prototype, 'fill', async () => {})
  t.mock.method(Cdp.prototype, 'evaluate', async () => value)
  for (value of [text, 'private-readback', null]) {
    const out = await tools.cua_browser_fill.execute({ selector: '#field', text })
    assert.equal(out.ok, value === text)
    assert.doesNotMatch(out.result, /private-/)
  }
  t.mock.method(Cdp.prototype, 'fill', async () => { throw new Error('driver: ' + text) })
  const error = await tools.cua_browser_fill.execute({ selector: '#field', text })
  assert.equal(error.ok, false)
  assert.doesNotMatch(error.result, /private-/)
})

test('browser screenshots are private, exclusive and attached once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cua-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'shot.png')
  const tool = setup(t, {
    attachments: { saveImages: async () => ['attachment'] },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
  }).cua_browser_screenshot
  const exec = { agent: { options: { provider: 'fake', model: 'fake' } } }
  let image = Buffer.from('first')
  t.mock.method(Cdp.prototype, 'screenshot', async () => image)
  assert.equal((await tool.execute({ path }, exec)).ok, true)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert.deepEqual(tool.finalizeContent(exec, { content: [] }), [{ type: 'image', attachment: 'attachment' }])
  assert.equal(tool.finalizeContent(exec, { content: [] }), undefined)
  image = Buffer.from('second')
  assert.equal((await tool.execute({ path }, exec)).ok, false)
  assert.equal(await readFile(path, 'utf8'), 'first')
})
