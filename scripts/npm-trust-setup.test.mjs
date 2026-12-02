import { test } from 'node:test'
import assert from 'node:assert/strict'

import { planTrust, repositoryProblems, trustArgs } from './npm-trust-setup.mjs'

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

test('trustArgs: the npm trust github command, no shell', () => {
  assert.deepEqual(trustArgs('@agentproto/cli'), [
    'trust', 'github', '@agentproto/cli', '--repo', 'agentproto/ts', '--file', 'release.yml', '--allow-publish', '--yes',
  ])
  assert.deepEqual(trustArgs('@agentproto/cli', { otp: '1' }).slice(-2), ['--otp', '1'])
})
