import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  classifyImports,
  importedPackages,
  importSpecifiers,
  packageOfSpecifier,
} from './check-bundle-externals.mjs'

test('importSpecifiers finds static, re-export, side-effect, dynamic and require imports', () => {
  const js = [
    'import { a } from "@agentproto/tool"',
    "export * from '@agentproto/driver/types'",
    'import "./polyfill.mjs"',
    'const m = await import("@agentproto/sandbox-e2b")',
    'const g = require("gray-matter")',
    'import type { X } from "@agentproto/harness";',
  ].join('\n')
  assert.deepEqual(importSpecifiers(js).sort(), [
    './polyfill.mjs',
    '@agentproto/driver/types',
    '@agentproto/harness',
    '@agentproto/sandbox-e2b',
    '@agentproto/tool',
    'gray-matter',
  ])
})

test('importSpecifiers ignores usage examples in comments and plain strings', () => {
  const dts = [
    '/**',
    ' *   import { InstalledCatalog, readPackCatalog } from "@agentproto/pack"',
    ' */',
    '// import x from "@agentproto/old"',
    'const msg = "install @agentproto/cli first"',
  ].join('\n')
  assert.deepEqual(importSpecifiers(dts), [])
})

test('packageOfSpecifier: scoped and bare names, subpaths, builtins and relative paths', () => {
  assert.equal(packageOfSpecifier('@agentproto/driver/types'), '@agentproto/driver')
  assert.equal(packageOfSpecifier('zod/v4'), 'zod')
  assert.equal(packageOfSpecifier('node:fs'), null)
  assert.equal(packageOfSpecifier('fs/promises'), null)
  assert.equal(packageOfSpecifier('./x.mjs'), null)
  assert.equal(packageOfSpecifier('/abs/x.mjs'), null)
  assert.equal(packageOfSpecifier('https://esm.sh/x'), null)
})

const ctx = {
  workspace: new Set(['@agentproto/cli', '@agentproto/runtime', '@agentproto/rendezvous', '@agentproto/harness']),
  privateNames: new Set(['@agentproto/runtime']),
}

test('classifyImports: private import fails, undeclared workspace import fails, third-party is a warning', () => {
  const pkg = {
    name: '@agentproto/cli',
    dependencies: { '@agentproto/rendezvous': 'workspace:*', zod: '^4' },
    devDependencies: { '@agentproto/runtime': 'workspace:*', '@agentproto/harness': 'workspace:*' },
  }
  const { failures, warnings } = classifyImports(
    pkg,
    ['@agentproto/runtime', '@agentproto/harness', '@agentproto/rendezvous', '@agentproto/cli', 'zod', 'canvas'],
    ctx,
  )
  assert.deepEqual(
    failures.map((f) => f.dep),
    ['@agentproto/harness', '@agentproto/runtime'],
  )
  assert.match(failures.find((f) => f.dep === '@agentproto/runtime').reason, /private/)
  assert.match(failures.find((f) => f.dep === '@agentproto/harness').reason, /not declared/)
  assert.deepEqual(warnings, ['canvas'])
})

test('classifyImports: peer and optional dependencies count as declared', () => {
  const pkg = { name: '@agentproto/sdk', peerDependencies: { '@mastra/core': '*' }, optionalDependencies: { '@agentproto/harness': '1' } }
  assert.deepEqual(classifyImports(pkg, ['@mastra/core', '@agentproto/harness'], ctx), { failures: [], warnings: [] })
})

test('importedPackages scans JS and d.ts under dist/, skipping node_modules and maps', () => {
  const dist = mkdtempSync(join(tmpdir(), 'cbe-dist-'))
  try {
    mkdirSync(join(dist, 'registry'), { recursive: true })
    mkdirSync(join(dist, 'node_modules', 'x'), { recursive: true })
    writeFileSync(join(dist, 'cli.mjs'), 'import { x } from "@agentproto/rendezvous"\nimport("node:fs")\n')
    writeFileSync(join(dist, 'registry', 'runtime.d.ts'), "import { Substrate } from '@agentproto/agent-runtime';\n")
    writeFileSync(join(dist, 'cli.mjs.map'), '{"sourcesContent":["import a from \\"@agentproto/in-a-map\\""]}')
    writeFileSync(join(dist, 'node_modules', 'x', 'i.mjs'), 'import "@agentproto/vendored"')
    assert.deepEqual(importedPackages(dist).sort(), ['@agentproto/agent-runtime', '@agentproto/rendezvous'])
  } finally {
    rmSync(dist, { recursive: true, force: true })
  }
})
