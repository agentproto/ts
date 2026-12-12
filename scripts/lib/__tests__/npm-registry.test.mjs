import assert from 'node:assert/strict'
import { test } from 'node:test'

import { escapeName, packageUrl, registryBase } from '../npm-registry.mjs'

test('registryBase honours NPM_CONFIG_REGISTRY and strips a trailing slash', () => {
  assert.equal(registryBase({}), 'https://registry.npmjs.org')
  assert.equal(registryBase({ NPM_CONFIG_REGISTRY: 'http://localhost:4873/' }), 'http://localhost:4873')
})

test('escapeName only touches scoped names', () => {
  assert.equal(escapeName('@agentproto/cli'), '@agentproto%2fcli')
  assert.equal(escapeName('agentproto'), 'agentproto')
})

test('packageUrl builds name and name/suffix URLs', () => {
  assert.equal(packageUrl('@a/b', '', {}), 'https://registry.npmjs.org/@a%2fb')
  assert.equal(packageUrl('@a/b', '1.0.0', {}), 'https://registry.npmjs.org/@a%2fb/1.0.0')
})
