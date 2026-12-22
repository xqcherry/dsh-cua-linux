import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

let mode = 'echo'
let failFirst = null
let spawnLog = null
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i]
  if (arg.startsWith('--mode=')) mode = arg.slice('--mode='.length)
  else if (arg === '--fail-first') failFirst = process.argv[++i]
  else if (arg === '--spawn-log') spawnLog = process.argv[++i]
}
if (spawnLog) appendFileSync(spawnLog, `${process.pid}\n`)

const lines = createInterface({ input: process.stdin })
lines.on('line', line => {
  if (!line.trim()) return
  let envelope
  try {
    envelope = JSON.parse(line)
  } catch {
    process.stdout.write(JSON.stringify({ error: 'invalid json' }) + '\n')
    return
  }
  if (failFirst && !existsSync(failFirst)) {
    writeFileSync(failFirst, 'failed-once')
    process.exit(0)
  }
  const request = envelope.request || {}
  const write = !['observe', 'state'].includes(request.operation)
  if (mode === 'hang' || (mode === 'hang-write' && write)) return
  if (mode === 'error') {
    process.stdout.write(JSON.stringify({ id: envelope.id, error: 'helper boom', refused: true }) + '\n')
    return
  }
  process.stdout.write(JSON.stringify({
    id: envelope.id,
    response: { pid: process.pid, mode, echo: request },
  }) + '\n')
})
lines.on('close', () => process.exit(0))
