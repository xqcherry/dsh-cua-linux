// Offline: no plugin, X server, or installed dependencies needed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { markdown, summarize } from './desktop-report.mjs'

const dir = process.argv[2] || 'benchmark-results'
const read = file => readFileSync(join(dir, file), 'utf8')
const summary = summarize(JSON.parse(read('samples.json')))
assert.deepEqual(JSON.parse(read('summary.json')), summary, 'summary.json differs from samples.json')
assert.equal(read('report.md'), markdown(summary), 'report.md differs from samples.json')
console.log(markdown(summary))
console.log('OK: summary.json and report.md match samples.json')
