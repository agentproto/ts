import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { workspacePackageDirs } from '../workspace.mjs'

test('finds nested packages, stops at a package root, skips node_modules, dist and dot dirs', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-'))
  const put = (rel, pkg) => {
    mkdirSync(join(root, rel), { recursive: true })
    writeFileSync(join(root, rel, 'package.json'), JSON.stringify(pkg))
  }
  put('packages/a', { name: 'a' })
  put('packages/a/template', { name: 'inner' })
  put('packages/group/b', { name: 'b' })
  put('adapters/c', { name: 'c', private: true })
  put('packages/node_modules/x', { name: 'x' })
  put('packages/.hidden/y', { name: 'y' })
  const found = workspacePackageDirs(root).map(({ dir, pkg }) => `${dir}:${pkg.name}`).sort()
  assert.deepEqual(found, ['adapters/c:c', 'packages/a:a', 'packages/group/b:b'])
})
