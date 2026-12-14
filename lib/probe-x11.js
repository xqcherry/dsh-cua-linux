// Isolate the probe's XI2 subscriptions and connection lifetime from active input.
import x11 from 'x11'
import { call } from './x11.js'
import { monitor, tryLock } from './arbiter.js'

const report = { x11: 'unknown', xtest: 'unknown', arbiter: 'unknown' }
let X
try {
  const display = await new Promise((resolve, reject) =>
    x11.createClient((error, value) => error ? reject(error) : resolve(value)))
  X = display.client
  const root = display.screen[0].root
  await call(X, 'GetGeometry', root)
  report.x11 = 'available'
  const extension = await call(X, 'QueryExtension', 'XTEST')
  if (extension.present) {
    await call(X, 'require', 'xtest')
    report.xtest = 'available'
    const watch = await monitor({ X, root }, call)
    try {
      await watch.idle()
      const unlock = await tryLock(process.env.DISPLAY)
      // A held lock also proves the lock mechanism is present.
      unlock?.()
      report.arbiter = 'available'
    } finally { watch.close() }
  } else {
    report.xtest = report.arbiter = 'unavailable'
  }
} catch (error) {
  if (report.x11 !== 'available') report.x11 = report.xtest = 'unavailable'
  if (error.refused || report.x11 === 'unavailable') report.arbiter = 'unavailable'
} finally {
  X?.terminate()
}
console.log(JSON.stringify(report))
