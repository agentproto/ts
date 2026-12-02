import { test } from 'node:test'
import assert from 'node:assert/strict'

import { computeBundleOwners, publicDependsOnPrivate } from './bundle-owners.mjs'

const pub = (name, extra = {}) => ({ name, ...extra })
const priv = (name, extra = {}) => ({ name, private: true, ...extra })
const ws = (...names) => Object.fromEntries(names.map((n) => [n, 'workspace:*']))

test('a private package bundled through devDependencies is owned by that public package', () => {
  const owners = computeBundleOwners([
    pub('@agentproto/cli', { devDependencies: ws('@agentproto/runtime') }),
    priv('@agentproto/runtime'),
  ])
  assert.deepEqual(Object.fromEntries(owners), { '@agentproto/runtime': ['@agentproto/cli'] })
})

test('the walk follows runtime edges of private packages, transitively', () => {
  const owners = computeBundleOwners([
    pub('@agentproto/cli', { devDependencies: ws('@agentproto/runtime') }),
    priv('@agentproto/runtime', { dependencies: ws('@agentproto/sandbox'), optionalDependencies: ws('@agentproto/voice') }),
    priv('@agentproto/sandbox', { peerDependencies: ws('@agentproto/secrets') }),
    priv('@agentproto/voice'),
    priv('@agentproto/secrets'),
  ])
  for (const n of ['@agentproto/runtime', '@agentproto/sandbox', '@agentproto/voice', '@agentproto/secrets']) {
    assert.deepEqual(owners.get(n), ['@agentproto/cli'], n)
  }
})

test("a private package's devDependencies are not followed (its test tooling ships nowhere)", () => {
  const owners = computeBundleOwners([
    pub('@agentproto/cli', { devDependencies: ws('@agentproto/runtime') }),
    priv('@agentproto/runtime', { devDependencies: ws('@agentproto/test-helpers') }),
    priv('@agentproto/test-helpers'),
  ])
  assert.equal(owners.has('@agentproto/test-helpers'), false)
})

test('the walk stops at a public package: its own release carries its private deps', () => {
  const owners = computeBundleOwners([
    pub('@agentproto/cli', { dependencies: ws('@agentproto/sdk') }),
    pub('@agentproto/sdk', { devDependencies: ws('@agentproto/tool') }),
    priv('@agentproto/tool'),
  ])
  assert.deepEqual(owners.get('@agentproto/tool'), ['@agentproto/sdk'])
})

test('several owners are collected and sorted; tooling and unknown names are ignored', () => {
  const owners = computeBundleOwners([
    pub('@agentproto/harness-codex', { devDependencies: ws('@agentproto/harness', '@agentproto/tooling', 'tsup') }),
    pub('@agentproto/cli', { devDependencies: ws('@agentproto/harness') }),
    priv('@agentproto/harness'),
    priv('@agentproto/tooling'),
  ])
  assert.deepEqual(owners.get('@agentproto/harness'), ['@agentproto/cli', '@agentproto/harness-codex'])
  assert.equal(owners.has('@agentproto/tooling'), false)
})

test('a private package no public package reaches has no owner', () => {
  const owners = computeBundleOwners([pub('@agentproto/cli'), priv('@agentproto/billing-postgres')])
  assert.equal(owners.size, 0)
})

test('a cycle among private packages terminates', () => {
  const owners = computeBundleOwners([
    pub('@agentproto/cli', { devDependencies: ws('@agentproto/a') }),
    priv('@agentproto/a', { dependencies: ws('@agentproto/b') }),
    priv('@agentproto/b', { dependencies: ws('@agentproto/a') }),
  ])
  assert.deepEqual([...owners.keys()].sort(), ['@agentproto/a', '@agentproto/b'])
})

test('publicDependsOnPrivate flags installable edges only, never devDependencies', () => {
  const bad = publicDependsOnPrivate([
    pub('@agentproto/cli', { dependencies: ws('@agentproto/runtime'), devDependencies: ws('@agentproto/agent-runtime') }),
    pub('@agentproto/sdk', { peerDependencies: ws('@agentproto/tool') }),
    priv('@agentproto/runtime'),
    priv('@agentproto/agent-runtime'),
    priv('@agentproto/tool'),
    priv('@agentproto/inner', { dependencies: ws('@agentproto/tool') }),
  ])
  assert.deepEqual(bad, [
    { name: '@agentproto/cli', field: 'dependencies', dep: '@agentproto/runtime' },
    { name: '@agentproto/sdk', field: 'peerDependencies', dep: '@agentproto/tool' },
  ])
})
