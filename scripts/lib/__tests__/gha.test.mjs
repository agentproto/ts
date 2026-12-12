import assert from 'node:assert/strict'
import { test } from 'node:test'

import { annotation, isActions, setOutput } from '../gha.mjs'

test('setOutput appends name=value when GITHUB_OUTPUT is set, else does nothing', () => {
  const calls = []
  assert.equal(setOutput('pending', true, { GITHUB_OUTPUT: '/tmp/o' }, (f, t) => calls.push([f, t])), true)
  assert.deepEqual(calls, [['/tmp/o', 'pending=true\n']])
  assert.equal(setOutput('pending', true, {}, () => assert.fail('must not write')), false)
})

test('annotation formats and escapes', () => {
  assert.equal(annotation('error', 'boom'), '::error::boom')
  assert.equal(annotation('warning', '50%\nnext'), '::warning::50%25%0Anext')
  assert.throws(() => annotation('debug', 'x'), /unknown annotation level/)
})

test('isActions reads GITHUB_ACTIONS', () => {
  assert.equal(isActions({ GITHUB_ACTIONS: 'true' }), true)
  assert.equal(isActions({}), false)
})
