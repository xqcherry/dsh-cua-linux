import { dispatched, markDispatch, mismatch, refusal, verified } from './receipt.js'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const helper = fileURLToPath(new URL('./atspi.py', import.meta.url))

export function requestAtspi(request, signal) {
  const write = !['observe', 'state'].includes(request.operation)
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', [helper], {
      timeout: 6000, maxBuffer: 1024 * 1024, signal,
    }, (error, stdout) => {
      if (error) {
        if (write && child.pid) markDispatch('unknown')
        reject(new Error(error.code === 'ENOENT'
          ? 'AT-SPI requires system Python 3 and its GObject bindings.'
          : 'AT-SPI request failed or timed out. Observe the window before retrying.'))
        return
      }
      try {
        const result = JSON.parse(stdout)
        if (result.error) throw result.refused ? refusal(result.error) : new Error(result.error)
        resolve(result)
      } catch (error) {
        if (error instanceof SyntaxError && write) markDispatch('unknown')
        reject(error)
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(request))
  })
}

export function elementReceipt(result, args) {
  if (result.dispatched !== true) {
    markDispatch('unknown')
    throw new Error('No AT-SPI acknowledgement.')
  }
  if (result.rejected) return mismatch('Application rejected the request.')
  if (args.text === undefined && !args.expectState) return dispatched('Action sent.')
  const subject = args.text === undefined ? 'Control state' : 'Text'
  if (result.verified === true) return verified(`${subject} read-back matches.`)
  if (result.verified === false) return mismatch(`${subject} read-back mismatch.`)
  return dispatched(`${subject} read-back unavailable.`, false)
}
