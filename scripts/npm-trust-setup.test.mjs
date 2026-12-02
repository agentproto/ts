import { test } from 'node:test'
import assert from 'node:assert/strict'

import { hasMatchingTrust, planTrust, repositoryProblems, trustArgs } from './npm-trust-setup.mjs'

const entry = (name, dir, extra = {}) => ({
  dir,
  pkg: { name, repository: { type: 'git', url: 'https://github.com/agentproto/ts', directory: dir }, ...extra },
})

test('plans every public package on npm; skips private ones and names not created yet', async () => {
  const entries = [
    entry('@agentproto/cli', 'packages/cli'),
    entry('@agentproto/sdk', 'packages/sdk'),
    entry('@agentproto/runtime', 'packages/runtime', { private: true }),
    entry('@agentproto/harness-codex', 'adapters/codex'),
  ]
  const exists = async ({ name }) => (name === '@agentproto/sdk' ? false : name === '@agentproto/harness-codex' ? null : true)
  const { todo, skipped, warnings } = await planTrust(entries, exists)
  assert.deepEqual(todo.map((t) => t.name), ['@agentproto/cli'])
  assert.deepEqual(skipped.map((s) => s.name), ['@agentproto/harness-codex', '@agentproto/sdk'])
  assert.match(skipped.find((s) => s.name === '@agentproto/sdk').why, /not on npm yet/)
  assert.deepEqual(warnings, [])
})

test('repositoryProblems: a missing directory or another repo would fail the OIDC publish (E422)', () => {
  assert.deepEqual(repositoryProblems(entry('@agentproto/cli', 'packages/cli'), 'agentproto/ts'), [])
  const noDir = { dir: 'packages/tool', pkg: { name: '@agentproto/tool', repository: { type: 'git', url: 'https://github.com/agentproto/ts' } } }
  assert.deepEqual(repositoryProblems(noDir, 'agentproto/ts'), ['repository.directory should be "packages/tool"'])
  const other = { dir: 'packages/x', pkg: { name: '@agentproto/x', repository: { url: 'git+https://github.com/someone/else.git', directory: 'packages/x' } } }
  assert.deepEqual(repositoryProblems(other, 'agentproto/ts'), ['repository.url should be https://github.com/agentproto/ts'])
  const gitPlus = { dir: 'packages/y', pkg: { name: '@agentproto/y', repository: { url: 'git+https://github.com/agentproto/ts.git', directory: 'packages/y' } } }
  assert.deepEqual(repositoryProblems(gitPlus, 'agentproto/ts'), [])
})

test('trustArgs: the npm trust github command, bound to the npm-publish environment, publish + stage, no shell', () => {
  assert.deepEqual(trustArgs('@agentproto/cli'), [
    'trust', 'github', '@agentproto/cli', '--repo', 'agentproto/ts', '--file', 'release.yml',
    '--env', 'npm-publish', '--allow-publish', '--allow-stage-publish', '--yes',
  ])
  assert.deepEqual(trustArgs('@agentproto/cli', { otp: '1' }).slice(-2), ['--otp', '1'])
  assert.ok(!trustArgs('@agentproto/cli', { env: '' }).includes('--env'))
})

test('plans unscoped packages this repo releases (create-agentproto-app), not the never-released placeholder', async () => {
  const entries = [
    entry('create-agentproto-app', 'packages/create-agentproto-app'),
    entry('agentproto', 'packages/agentproto-placeholder'),
    entry('@agentproto/cli', 'packages/cli'),
  ]
  const released = ({ dir }) => dir !== 'packages/agentproto-placeholder' // the placeholder has no CHANGELOG.md
  const { todo } = await planTrust(entries, async () => true, { released })
  assert.deepEqual(todo.map((t) => t.name), ['@agentproto/cli', 'create-agentproto-app'])
})

test('hasMatchingTrust: repo, workflow file and environment in one configuration; unreadable output is null', () => {
  const nested = JSON.stringify([{ type: 'github', claims: { repository: 'agentproto/ts', workflow_ref: { file: 'release.yml' }, environment: 'npm-publish' } }])
  assert.equal(hasMatchingTrust(nested), true)
  assert.equal(hasMatchingTrust(JSON.stringify([{ repository: 'agentproto/ts', file: 'release.yml', environment: 'other' }])), false)
  assert.equal(hasMatchingTrust(JSON.stringify({ configs: [{ owner: 'agentproto', repository: 'ts', file: 'ci.yml', environment: 'npm-publish' }] })), false)
  assert.equal(hasMatchingTrust('[]'), false)
  assert.equal(hasMatchingTrust('No trusted publishers'), null)
})
