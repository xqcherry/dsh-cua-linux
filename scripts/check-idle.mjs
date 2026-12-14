// Run only under scripts/isolated-cinnamon.sh. No real desktop or user key data.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { call, close, connect, requireInput } from '../lib/x11.js'

assert.equal(process.env.CUA_PRIVATE_DISPLAY, process.env.DISPLAY)
assert.ok(process.env.DISPLAY)
const { X, root } = await connect()
const xtest = await requireInput()
try {
  const xi = await call(X, 'require', 'xinput')
  const saver = await call(X, 'require', 'screen-saver')
  await call(xi, 'XIQueryVersion', 2, 2)
  const sources = (await call(xi, 'XIQueryDevice', 0)).filter(d => d.name.includes(' XTEST '))
  const events = []
  X.on('event', e => {
    if (sources.some(d => d.deviceId === e.sourceId)) events.push(e.name)
  })
  xi.XISelectEvents(root, { deviceId: 1, mask: ['RawMotion', 'RawKeyPress', 'RawKeyRelease'] })
  const idle = async () => (await call(saver, 'QueryInfo', root)).idle
  for (const action of ['motion', 'shift']) {
    await wait(1000)
    const before = await idle()
    if (action === 'motion') xtest.FakeInput(6, 0, 0, root, 33, 45)
    else {
      const rows = await call(X, 'GetKeyboardMapping', 8, 248)
      const shift = rows.findIndex(row => row[0] === 0xffe1)
      assert.ok(shift >= 0)
      xtest.FakeInput(2, shift + 8, 0, root, 0, 0)
      xtest.FakeInput(3, shift + 8, 0, root, 0, 0)
    }
    await wait(50)
    const after = await idle()
    console.log(action, { before, after })
    assert.ok(before >= 800 && after < 800)
  }
  assert.deepEqual(events, ['XIRawMotion', 'XIRawKeyPress', 'XIRawKeyRelease'])
} finally { close() }
