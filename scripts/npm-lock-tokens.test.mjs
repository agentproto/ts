import { test } from 'node:test'
import assert from 'node:assert/strict'

import { applyLocks, buildLockArgs, classify } from './npm-lock-tokens.mjs'
import { latestUsesTrustedPublishing, parseArgs, selectPackages } from './lib/npm-maintainer.mjs'

// Shapes copied from the live registry (2026-12-02): prettier@3.10.1 was
// published by trusted publishing, @agentproto/cli@1.41.0 with NPM_TOKEN.
const OIDC_USER = { name: 'GitHub Actions', email: 'npm-oidc-no-reply@github.com', trustedPublisher: { id: 'github', oidcConfigId: '6a2815f8-efc5-4097-8ac1-f6adf7b9a346' } }
const TOKEN_USER = { name: 'agentiknet', email: 'maintainer@example.com' }
const packument = (latest, npmUser) => ({ 'dist-tags': { latest }, versions: { [latest]: { _npmUser: npmUser } } })

test('latestUsesTrustedPublishing: only a latest version carrying _npmUser.trustedPublisher counts', () => {
  assert.equal(latestUsesTrustedPublishing(packument('3.10.1', OIDC_USER)), true)
  assert.equal(latestUsesTrustedPublishing(packument('1.41.0', TOKEN_USER)), false)
  // An older trusted-published version does not make a token-published latest safe.
  const mixed = { 'dist-tags': { latest: '2.0.0' }, versions: { '1.0.0': { _npmUser: OIDC_USER }, '2.0.0': { _npmUser: TOKEN_USER } } }
  assert.equal(latestUsesTrustedPublishing(mixed), false)
  assert.equal(latestUsesTrustedPublishing(null), false)
})

test('buildLockArgs: mfa=publish locks tokens out, --unlock restores mfa=automation, --otp forwarded', () => {
  assert.deepEqual(buildLockArgs('@agentproto/cli'), ['access', 'set', 'mfa=publish', '@agentproto/cli'])
  assert.deepEqual(buildLockArgs('a', { unlock: true, otp: '123456' }), ['access', 'set', 'mfa=automation', 'a', '--otp=123456'])
})

test('classify: locks only packages whose latest version went through trusted publishing', async () => {
  const table = {
    '@agentproto/cli': [200, packument('1.41.0', TOKEN_USER)],
    'create-agentproto-app': [200, packument('0.3.13', OIDC_USER)],
    '@agentproto/sdk': [404, null],
    flaky: [503, null],
  }
  const fetchImpl = async (url) => {
    const [status, body] = table[decodeURIComponent(url.split('registry.npmjs.org/')[1])]
    return { status, json: async () => body }
  }
  const { lockable, blocked } = await classify(Object.keys(table), { fetchImpl })
  assert.deepEqual(lockable, ['create-agentproto-app'])
  assert.deepEqual(blocked.map((b) => [b.name, b.reason]), [
    ['@agentproto/cli', 'latest version not published through trusted publishing yet'],
    ['@agentproto/sdk', 'not on npm'],
    ['flaky', 'registry answered 503'],
  ])
})

test('applyLocks dry run prints and spawns nothing; --apply spawns npm with the terminal attached', async () => {
  const calls = []
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    return { status: args[3] === 'b' ? 1 : 0 }
  }
  const out = []
  await applyLocks(['a'], { apply: false, otp: '999999', sleepMs: 0, spawn, log: (l) => out.push(l), wait: async () => {} })
  assert.equal(calls.length, 0)
  assert.deepEqual(out, ['npm access set mfa=publish a --otp=<code>'])
  const res = await applyLocks(['a', 'b'], { apply: true, otp: null, sleepMs: 0, spawn, log: () => {}, wait: async () => {} })
  assert.deepEqual(res, { done: ['a'], failed: ['b'] })
  assert.ok(calls.every((c) => c.cmd === 'npm' && c.opts.stdio === 'inherit'))
})

test('parseArgs / selectPackages: dry run by default, --apply to act, only known public packages', () => {
  assert.equal(parseArgs([]).apply, false)
  const o = parseArgs(['--apply', '--only', 'a,b', '--limit=1', '--otp=123456', '--unlock'])
  assert.deepEqual([o.apply, o.only, o.limit, o.otp, o.unlock], [true, ['a', 'b'], 1, '123456', true])
  assert.throws(() => parseArgs(['--run']), /unknown argument/)
  assert.deepEqual(selectPackages(['b', 'a'], { only: ['b'] }), ['b'])
  assert.throws(() => selectPackages(['a'], { only: ['left-pad'] }), /not a public package of this repo: left-pad/)
})
