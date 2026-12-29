import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { planPublishLayers } from './lib/release-deps.mjs'
import { alreadyPublishedOnly, classifyFailure, runPublish, runStagedPublish } from './publish-with-retry.mjs'

test('classifyFailure: HTTP 429 is transient', () => {
  assert.equal(classifyFailure('npm WARN publish ... \ngit push failed: HTTP 429 Too Many Requests'), 'transient')
})

test('classifyFailure: fatal error in commit_refs is transient', () => {
  assert.equal(classifyFailure('To github.com/x/y\n ! [remote rejected] v1.0.0 -> v1.0.0 (fatal error in commit_refs)'), 'transient')
})

test('classifyFailure: remote rejected is transient', () => {
  assert.equal(classifyFailure("! [remote rejected] refs/tags/a@1.0.0 (some reason)"), 'transient')
})

test('classifyFailure: unexpected disconnect while reading sideband packet is transient', () => {
  assert.equal(classifyFailure('fatal: unexpected disconnect while reading sideband packet'), 'transient')
})

test('classifyFailure: npm 403 / package-name-unpublishable is non-transient', () => {
  assert.equal(classifyFailure('npm ERR! 403 Forbidden - PUT https://registry.npmjs.org/x - You cannot publish over the previously published version'), 'non-transient')
  assert.equal(classifyFailure('Error: ENOENT no such file or directory'), 'non-transient')
})

test('classifyFailure: empty output is non-transient (never retry blind)', () => {
  assert.equal(classifyFailure(''), 'non-transient')
  assert.equal(classifyFailure(null), 'non-transient')
})

test('alreadyPublishedOnly: every package refused as already published → their names', () => {
  const out = [
    '🦋  error an error occurred while publishing @agentproto/tool: E409 409 Conflict - PUT https://registry.npmjs.org/@agentproto%2ftool - Cannot publish over previously staged version "0.5.0".',
    '🦋  error an error occurred while publishing @agentproto/runtime: E409 409 Conflict - PUT https://registry.npmjs.org/@agentproto%2fruntime - Cannot publish over previously staged version "5.14.0".',
    'npm ERR! 403 Forbidden',
    '🦋  error an error occurred while publishing @agentproto/cli: E403 403 Forbidden - You cannot publish over the previously published versions: 1.0.0.',
  ].join('\n')
  assert.deepEqual(alreadyPublishedOnly(out), ['@agentproto/tool', '@agentproto/runtime', '@agentproto/cli'])
})

test('alreadyPublishedOnly: any other failure → null (stays a real failure)', () => {
  const out = [
    '🦋  error an error occurred while publishing @agentproto/tool: E409 409 Conflict - Cannot publish over previously staged version "0.5.0".',
    '🦋  error an error occurred while publishing @agentproto/cli: E401 Unauthorized',
  ].join('\n')
  assert.equal(alreadyPublishedOnly(out), null)
})

test('alreadyPublishedOnly: no per-package failure at all → null', () => {
  assert.equal(alreadyPublishedOnly('Error: build failed'), null)
  assert.equal(alreadyPublishedOnly(''), null)
  assert.equal(alreadyPublishedOnly(null), null)
})

test('runPublish: an already-published-only failure succeeds without retrying', async () => {
  const logs = []
  const cmd = `node -e "console.error('an error occurred while publishing @agentproto/tool: E409 409 Conflict - Cannot publish over previously staged version \\"0.5.0\\".'); process.exit(1)"`
  const code = await runPublish({ command: cmd, backoffMs: [0, 0], log: (m) => logs.push(m) })
  assert.equal(code, 0)
  assert.equal(logs.filter((l) => l.includes('attempt')).length, 1)
  assert.ok(logs.some((l) => l.includes('treating as success')))
})

/** Workspace fixture with the SDK, the scaffolder template that depends on it,
 *  and the CLI that depends on the scaffolder. */
function makePublishFixture() {
  const root = mkdtempSync(join(tmpdir(), 'publish-with-retry-'))
  const put = (rel, value) => {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  }
  put('packages/sdk/package.json', { name: '@agentproto/sdk', version: '0.1.4' })
  put('packages/create-agentproto-app/package.json', { name: 'create-agentproto-app', version: '0.6.0', dependencies: { 'gray-matter': '^4.0.3' } })
  put('packages/create-agentproto-app/templates/react-ts/ui/package.json', {
    name: '__APP_SLUG__-ui',
    dependencies: { '@agentproto/sdk': '^__SDK_VERSION__' },
  })
  put('packages/cli/package.json', { name: '@agentproto/cli', version: '1.0.0', dependencies: { 'create-agentproto-app': 'workspace:*' } })
  const packagesFile = join(root, 'pending.txt')
  writeFileSync(packagesFile, '@agentproto/sdk@0.1.4\ncreate-agentproto-app@0.6.0\n@agentproto/cli@1.0.0\n')
  return { root, packagesFile }
}

function privateState(root) {
  return Object.fromEntries(
    ['sdk', 'create-agentproto-app', 'cli'].map((dir) => [
      dir,
      JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8')).private === true,
    ]),
  )
}

test('runStagedPublish: follows generated template dependencies and publishes dependencies first', async () => {
  const { root, packagesFile } = makePublishFixture()
  const calls = []
  const visibleByCall = []
  const run = ({ command }) => {
    calls.push(command)
    if (command === 'pnpm build') return { status: 0, stdout: '', stderr: '' }
    const state = privateState(root)
    visibleByCall.push(Object.keys(state).filter((dir) => !state[dir]).sort())
    return { status: 0, stdout: '', stderr: '' }
  }
  const code = await runStagedPublish({
    root,
    packagesFile,
    buildCommand: 'pnpm build',
    publishCommand: 'pnpm changeset publish',
    log: () => {},
    run,
    sleep: async () => {},
  })
  assert.equal(code, 0)
  assert.deepEqual(calls, ['pnpm build', 'pnpm changeset publish', 'pnpm changeset publish', 'pnpm changeset publish'])
  // create-agentproto-app's own package.json never names @agentproto/sdk; only
  // its generated template does, so it must still wait for the SDK layer.
  assert.deepEqual(visibleByCall, [
    ['sdk'],
    ['create-agentproto-app', 'sdk'],
    ['cli', 'create-agentproto-app', 'sdk'],
  ])
  assert.deepEqual(privateState(root), { sdk: false, 'create-agentproto-app': false, cli: false })
})

test('runStagedPublish: a failed dependency layer stops before its dependents publish', async () => {
  const { root, packagesFile } = makePublishFixture()
  const publishCalls = []
  const run = ({ command }) => {
    if (command === 'pnpm build') return { status: 0, stdout: '', stderr: '' }
    const state = privateState(root)
    const visible = Object.keys(state).filter((dir) => !state[dir]).sort()
    publishCalls.push(visible)
    // @agentproto/sdk@0.1.4 is refused (ENEEDAUTH); changeset publish would
    // otherwise carry on to create-agentproto-app and @agentproto/cli.
    return { status: 1, stdout: '', stderr: 'an error occurred while publishing @agentproto/sdk: ENEEDAUTH' }
  }
  const code = await runStagedPublish({
    root,
    packagesFile,
    buildCommand: 'pnpm build',
    publishCommand: 'pnpm changeset publish',
    log: () => {},
    run,
    sleep: async () => {},
  })
  assert.equal(code, 1)
  assert.deepEqual(publishCalls, [['sdk']])
  assert.deepEqual(privateState(root), { sdk: false, 'create-agentproto-app': false, cli: false })
})

test('planPublishLayers: cycle members share a layer, their dependents stay later', () => {
  const packages = [
    { name: '@scope/d', dependencies: ['@scope/c'] },
    { name: '@scope/a', dependencies: ['@scope/b'] },
    { name: '@scope/b', dependencies: ['@scope/a'] },
    { name: '@scope/c', dependencies: ['@scope/a'] },
    { name: '@scope/z', dependencies: [] },
  ]
  assert.deepEqual(planPublishLayers(packages), [
    ['@scope/a', '@scope/b', '@scope/z'],
    ['@scope/c'],
    ['@scope/d'],
  ])
})

test('planPublishLayers: dependencies outside a cycle still publish first', () => {
  const packages = [
    { name: '@scope/a', dependencies: ['@scope/b', '@scope/base'] },
    { name: '@scope/b', dependencies: ['@scope/a'] },
    { name: '@scope/base', dependencies: [] },
    { name: '@scope/c', dependencies: ['@scope/a'] },
  ]
  assert.deepEqual(planPublishLayers(packages), [
    ['@scope/base'],
    ['@scope/a', '@scope/b'],
    ['@scope/c'],
  ])
})
