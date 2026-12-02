import { test } from 'node:test'
import assert from 'node:assert/strict'

import { deprecateArgs, internalMessage, planDeprecations, registryState, renamedMessage } from './npm-deprecate-internal.mjs'

const pkgs = [
  { name: '@agentproto/cli' },
  { name: '@agentproto/runtime', private: true },
  { name: '@agentproto/tool', private: true },
  { name: '@agentproto/pair-page', private: true },
  { name: '@agentproto/harness-codex' },
  { name: '@agentproto/harness-new' },
  { name: 'agentproto-vscode', private: true },
]
const registry = {
  '@agentproto/runtime': { exists: true, latest: '6.1.0', deprecated: false },
  '@agentproto/tool': { exists: true, latest: '0.8.1', deprecated: true },
  '@agentproto/pair-page': { exists: false, latest: null, deprecated: false },
  '@agentproto/adapter-codex': { exists: true, latest: '0.3.0', deprecated: false },
  '@agentproto/adapter-new': { exists: false, latest: null, deprecated: false },
}
const state = async (name) => registry[name] ?? null

test('plans internal packages and renamed harness names; skips deprecated, unpublished and public ones', async () => {
  const { todo, skipped } = await planDeprecations(pkgs, state)
  assert.deepEqual(
    todo.map((t) => [t.name, t.reason]),
    [
      ['@agentproto/adapter-codex', 'renamed'],
      ['@agentproto/runtime', 'internal'],
    ],
  )
  assert.equal(todo[0].message, renamedMessage('@agentproto/adapter-codex', '@agentproto/harness-codex'))
  assert.equal(todo[1].message, internalMessage('@agentproto/runtime'))
  assert.deepEqual(Object.fromEntries(skipped.map((s) => [s.name, s.why.split(' ')[0]])), {
    '@agentproto/adapter-new': 'never',
    '@agentproto/pair-page': 'never',
    '@agentproto/tool': 'already',
  })
})

test('--only and --skip narrow the plan; an unanswered registry is skipped, never guessed', async () => {
  const only = await planDeprecations(pkgs, state, { only: new Set(['@agentproto/runtime']) })
  assert.deepEqual(only.todo.map((t) => t.name), ['@agentproto/runtime'])
  const skip = await planDeprecations(pkgs, state, { skip: new Set(['@agentproto/runtime']) })
  assert.ok(!skip.todo.some((t) => t.name === '@agentproto/runtime'))
  const down = await planDeprecations([{ name: '@agentproto/x', private: true }], async () => null)
  assert.deepEqual(down.todo, [])
  assert.match(down.skipped[0].why, /re-run/)
})

test('a renamed name is not planned while the old adapter- package is still in the workspace', async () => {
  const { todo } = await planDeprecations([{ name: '@agentproto/harness-codex' }, { name: '@agentproto/adapter-codex' }], state)
  assert.deepEqual(todo, [])
})

test('deprecateArgs covers every version, passes the message as one argv, adds --otp', () => {
  assert.deepEqual(deprecateArgs({ name: '@agentproto/runtime', message: 'a b' }), ['deprecate', '@agentproto/runtime@*', 'a b'])
  assert.deepEqual(deprecateArgs({ name: '@agentproto/runtime', message: 'm' }, '123456').slice(-2), ['--otp', '123456'])
})

test('registryState reads the latest version doc: deprecated, missing, unknown', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('gone')) return { status: 404 }
    if (url.includes('flaky')) return { status: 503 }
    return { status: 200, json: async () => ({ version: '1.2.3', deprecated: 'use x' }) }
  }
  assert.deepEqual(await registryState('@agentproto/a', fetchImpl), { exists: true, latest: '1.2.3', deprecated: true })
  assert.deepEqual(await registryState('@agentproto/gone', fetchImpl), { exists: false, latest: null, deprecated: false })
  assert.equal(await registryState('@agentproto/flaky', fetchImpl), null)
})
