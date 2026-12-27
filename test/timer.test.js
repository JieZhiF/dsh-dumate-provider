/**
 * Timer-service key compatibility between DSH 0.3 and 0.4.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { bindTimer } from '../src/timer.js'

function fakeCtx() {
  const registrations = []
  const ctx = {
    inject(keys, callback) {
      registrations.push({ keys, callback })
    },
  }
  return { ctx, registrations }
}

function fakeScope(calls) {
  return {
    effect(setup, label) {
      calls.push(label)
      setup()
    },
  }
}

test('bindTimer registers both Timer service spellings and runs setup once on 0.4', () => {
  const { ctx, registrations } = fakeCtx()
  const calls = []
  bindTimer(ctx, 'refresh', () => { calls.push('setup') })
  assert.deepEqual(registrations.map(entry => entry.keys), [['std:timer'], ['timer']])

  registrations[0].callback(fakeScope([]))
  registrations[1].callback({ effect() { throw new Error('setup ran twice') } })
  assert.equal(calls.length, 1)
})

test('bindTimer runs setup once when only the older timer service appears', () => {
  const { ctx, registrations } = fakeCtx()
  const calls = []
  bindTimer(ctx, 'scheduler', scoped => { calls.push(scoped.marker) })
  const scope = { ...fakeScope([]), marker: 'old-host' }

  registrations[1].callback(scope)
  registrations[0].callback({ effect() { throw new Error('setup ran twice') } })
  assert.deepEqual(calls, ['old-host'])
})
