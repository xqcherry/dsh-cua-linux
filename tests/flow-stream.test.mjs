import { test } from 'node:test'
import assert from 'node:assert/strict'
import { consumeStepStream } from '../lib/flow/stream.js'
import { compileWorkflow } from '../lib/flow/workflow.js'

function validate(raw) {
  return compileWorkflow({ op: 'act', wid: 55, steps: [raw] }).steps[0]
}

function click(name) {
  return { op: 'click', name }
}

function verifiedOutcome(step) {
  return {
    status: step.op === 'click' ? 'dispatched' : 'verified',
    verified: step.op === 'click' ? null : true,
    dispatched: true,
  }
}

test('stream executes one complete structured step at a time and feeds results back', async () => {
  const steps = [click('A'), click('B'), click('C')]
  const gates = steps.map(() => Promise.withResolvers())
  let yielded = 0
  let closed = false
  async function* source() {
    try {
      for (const step of steps) {
        yielded++
        yield step
        await gates[yielded - 1].promise
      }
    } finally {
      closed = true
    }
  }
  const executed = []
  const observed = []
  const summary = await consumeStepStream(source(), {
    validateStep: validate,
    executeStep: async (step, context) => {
      assert.equal(context.index, executed.length + 1)
      executed.push(step.name)
      return verifiedOutcome(step)
    },
    onResult: (result, { index }) => {
      observed.push([index, result.status])
      gates[index - 1].resolve()
    },
  })
  assert.equal(summary.status, 'completed')
  assert.equal(summary.completed, 3)
  assert.equal(summary.dispatched, 3)
  assert.deepEqual(executed, ['A', 'B', 'C'])
  assert.deepEqual(observed, [[1, 'dispatched'], [2, 'dispatched'], [3, 'dispatched']])
  assert.equal(yielded, 3)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, true)
})

test('stream rejects partial/non-object items and never evaluates strings', async () => {
  for (const [item, status, pattern] of [
    ['{"op":"click","name":"A"}', 'invalid', /structured step object/],
    [{ op: 'click' }, 'refused', /name/],
    [{ op: 'click', name: 'A', script: 'run()' }, 'refused', /unsupported field "script"/],
  ]) {
    let executed = 0
    let yielded = 0
    async function* source() {
      yielded++
      yield item
      yielded++
      yield click('later')
    }
    const summary = await consumeStepStream(source(), {
      validateStep: validate,
      executeStep: async () => {
        executed++
        return verifiedOutcome(click('x'))
      },
    })
    assert.equal(summary.status, status)
    assert.match(summary.reason, pattern)
    assert.equal(executed, 0)
    assert.equal(yielded, 1)
  }
})

test('a failed or mismatching step stops consumption of later steps', async () => {
  const executed = []
  let yielded = 0
  const steps = [click('A'), click('B'), click('C')]
  async function* source() {
    for (const step of steps) {
      yielded++
      yield step
    }
  }
  const summary = await consumeStepStream(source(), {
    validateStep: validate,
    executeStep: async step => {
      executed.push(step.name)
      if (step.name === 'B') {
        return { status: 'failed', verified: false, dispatched: true, reason: 'read-back mismatch' }
      }
      return verifiedOutcome(step)
    },
  })
  assert.equal(summary.status, 'failed')
  assert.equal(summary.completed, 1)
  assert.deepEqual(executed, ['A', 'B'])
  assert.equal(yielded, 2)
  assert.equal(summary.failedStep.index, 2)
  assert.match(summary.failedStep.reason, /mismatch/)
})

test('shouldStop and onResult=false stop immediately without pulling another step', async () => {
  {
    let yielded = 0
    async function* source() {
      for (const name of ['A', 'B', 'C']) {
        yielded++
        yield click(name)
      }
    }
    const summary = await consumeStepStream(source(), {
      validateStep: validate,
      executeStep: async step => verifiedOutcome(step),
      shouldStop: (result, { index }) => index === 1,
    })
    assert.equal(summary.status, 'stopped')
    assert.equal(summary.completed, 1)
    assert.equal(yielded, 1)
  }
  {
    let yielded = 0
    async function* source() {
      for (const name of ['A', 'B']) {
        yielded++
        yield click(name)
      }
    }
    const summary = await consumeStepStream(source(), {
      validateStep: validate,
      executeStep: async step => verifiedOutcome(step),
      onResult: () => false,
    })
    assert.equal(summary.status, 'stopped')
    assert.equal(summary.completed, 0)
    assert.equal(yielded, 1)
  }
})

test('cancellation and timeout interrupt a stalled producer and close it', async () => {
  {
    let returnCalls = 0
    const iterator = {
      [Symbol.asyncIterator]() { return this },
      next() { return new Promise(() => {}) },
      return() {
        returnCalls++
        return Promise.resolve({ done: true })
      },
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('cancelled')), 10)
    const summary = await consumeStepStream(iterator, {
      validateStep: validate,
      executeStep: async () => { throw new Error('should not execute') },
      signal: controller.signal,
    })
    clearTimeout(timer)
    assert.equal(summary.status, 'cancelled')
    assert.match(summary.reason, /cancelled/)
    assert.equal(returnCalls, 1)
  }
  {
    let returnCalls = 0
    const iterator = {
      [Symbol.asyncIterator]() { return this },
      next() { return new Promise(() => {}) },
      return() {
        returnCalls++
        return Promise.resolve({ done: true })
      },
    }
    const summary = await consumeStepStream(iterator, {
      validateStep: validate,
      executeStep: async () => { throw new Error('should not execute') },
      timeoutMs: 30,
    })
    assert.equal(summary.status, 'timeout')
    assert.match(summary.reason, /FLOW_TIMEOUT|timed out/)
    assert.equal(returnCalls, 1)
  }
})

test('stream enforces the step cap and optional verified requirement', async () => {
  {
    let executed = 0
    const steps = Array.from({ length: 13 }, (_, index) => click(`S${index}`))
    const summary = await consumeStepStream(steps, {
      validateStep: validate,
      executeStep: async step => {
        executed++
        return verifiedOutcome(step)
      },
    })
    assert.equal(summary.status, 'stopped')
    assert.match(summary.reason, /STREAM_LIMIT/)
    assert.equal(executed, 12)
    assert.equal(summary.results.length, 12)
  }
  {
    let executed = 0
    const steps = [click('A'), click('B')]
    const summary = await consumeStepStream(steps, {
      validateStep: validate,
      executeStep: async step => {
        executed++
        return { status: 'dispatched', verified: null, dispatched: true }
      },
      requireVerified: true,
    })
    assert.equal(summary.status, 'failed')
    assert.equal(executed, 1)
    assert.equal(summary.completed, 0)
  }
})
