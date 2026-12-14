import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  bundledPrivatePackageMap,
  bundleOwnerMap,
  changedBundledPackages,
  changedReleaseTargets,
  changedPublishablePackages,
  isBundleAffecting,
  isPublishAffecting,
  publishablePackageMap,
  workspacePackageDirs,
  publishedFileEntries,
} from './check-changeset-coverage.mjs'

const pkgMap = new Map([
  ['packages/auth/', '@agentproto/auth'],
  ['packages/cli/', '@agentproto/cli'],
  ['adapters/hermes/', '@agentproto/adapter-hermes'],
  ['packages/catalog-sync/', '@agentproto/catalog-sync'],
])

// Stand-in for each package.json `files` array, so these tests don't read disk.
const FILES = {
  'packages/auth/': ['dist', 'skill', 'README.md', 'LICENSE'],
  'packages/cli/': ['dist', 'README.md'],
  'adapters/hermes/': ['dist', 'HERMES.md', 'SECRETS.md', 'README.md'],
  'packages/catalog-sync/': ['dist', 'snapshots', 'README.md', 'LICENSE'],
}
const opts = { filesOf: (prefix) => FILES[prefix] }

test('src change counts as publish-affecting', () => {
  const touched = changedPublishablePackages(['packages/auth/src/eligibility.ts'], pkgMap, opts)
  assert.deepEqual([...touched], ['@agentproto/auth'])
})

test('package.json change counts', () => {
  const touched = changedPublishablePackages(['packages/cli/package.json'], pkgMap, opts)
  assert.deepEqual([...touched], ['@agentproto/cli'])
})

test('a package-root README / LICENSE counts, docs outside files[] do not', () => {
  assert.deepEqual([...changedPublishablePackages(['packages/auth/README.md'], pkgMap, opts)], ['@agentproto/auth'])
  assert.deepEqual([...changedPublishablePackages(['packages/auth/LICENSE'], pkgMap, opts)], ['@agentproto/auth'])
  assert.equal(changedPublishablePackages(['packages/auth/docs/x.md'], pkgMap, opts).size, 0)
  assert.equal(isPublishAffecting('README.md', ['dist']), true)
  assert.equal(isPublishAffecting('docs/README.md', ['dist']), false)
})

test('test / config changes do NOT count', () => {
  const touched = changedPublishablePackages(
    [
      'packages/auth/src/__tests__/x.test.ts',
      'packages/cli/tsconfig.json',
      'packages/cli/dist/index.mjs',
    ],
    pkgMap,
    opts,
  )
  assert.equal(touched.size, 0)
})

test('the #1770 scenario: a test-only edit under src/ demands no bump', () => {
  const touched = changedPublishablePackages(
    ['packages/catalog-sync/src/__tests__/llm-context-windows.test.ts'],
    pkgMap,
    opts,
  )
  assert.equal(touched.size, 0)
})

test('every test shape under src/ is excluded; real src next to it still counts', () => {
  for (const rest of [
    'src/__tests__/helpers.ts',
    'src/deep/__tests__/fixture.json',
    'src/foo.test.ts',
    'src/foo.spec.mts',
    'src/bar/baz.test.tsx',
    'src/__snapshots__/foo.test.ts.snap',
  ]) {
    assert.equal(isPublishAffecting(rest, ['dist']), false, rest)
  }
  for (const rest of ['src/index.ts', 'src/testing.ts', 'src/latest.ts', 'src/spec/schema.ts']) {
    assert.equal(isPublishAffecting(rest, ['dist']), true, rest)
  }
})

test('published non-src `files` entries count: catalog-sync snapshots, adapter docs, auth skill', () => {
  const touched = changedPublishablePackages(
    [
      'packages/catalog-sync/snapshots/openrouter.json',
      'adapters/hermes/HERMES.md',
      'packages/auth/skill/SKILL.md',
    ],
    pkgMap,
    opts,
  )
  assert.deepEqual([...touched].sort(), [
    '@agentproto/adapter-hermes',
    '@agentproto/auth',
    '@agentproto/catalog-sync',
  ])
})

test('a path merely sharing a `files` entry prefix does not count', () => {
  assert.equal(isPublishAffecting('snapshots-old/x.json', ['snapshots']), false)
  assert.equal(isPublishAffecting('HERMES.md.bak', ['HERMES.md']), false)
  assert.equal(isPublishAffecting('snapshots', ['snapshots']), true)
})

test('publishedFileEntries drops dist/README/LICENSE and negations, trims globs', () => {
  assert.deepEqual(
    publishedFileEntries([
      'dist',
      'dist/**/*.mjs',
      'README.md',
      'LICENSE',
      'license.txt',
      '!snapshots/tmp',
      './schemas/',
      'skills/**/*.md',
      '**/*.json',
      '.claude-plugin',
    ]),
    ['schemas', 'skills', '.claude-plugin'],
  )
  assert.deepEqual(publishedFileEntries(undefined), [])
})

test('reads `files` from disk by default: real catalog-sync snapshots count', () => {
  const map = publishablePackageMap()
  const touched = changedPublishablePackages(
    ['packages/catalog-sync/snapshots/x.json', 'packages/catalog-sync/src/__tests__/y.test.ts'],
    map,
  )
  assert.deepEqual([...touched], ['@agentproto/catalog-sync'])
})

test('the #470 scenario: both auth and cli src changed → both flagged', () => {
  const touched = changedPublishablePackages(
    ['packages/auth/src/eligibility.ts', 'packages/cli/src/cli.ts'],
    pkgMap,
    opts,
  )
  assert.deepEqual([...touched].sort(), ['@agentproto/auth', '@agentproto/cli'])
})

test('files outside any package map to nothing', () => {
  const touched = changedPublishablePackages(['scripts/foo.mjs', '.github/workflows/ci.yml'], pkgMap, opts)
  assert.equal(touched.size, 0)
})

test('publishablePackageMap excludes private packages and finds real ones', () => {
  const map = publishablePackageMap()
  // Every value is a public @agentproto package; auth is present, the private
  // vscode extension is not.
  const names = [...map.values()]
  assert.ok(names.includes('@agentproto/auth'), 'auth should be discovered')
  assert.ok(!names.includes('agentproto-vscode'), 'private vscode must be excluded')
  assert.ok(names.every((n) => n.startsWith('@agentproto/')))
})

test('publishablePackageMap finds nested packages under a grouping dir (packages/driver/core)', () => {
  const map = publishablePackageMap()
  assert.equal(map.get('packages/driver/core/'), '@agentproto/driver')
  const touched = changedPublishablePackages(['packages/driver/core/src/index.ts'], map)
  assert.deepEqual([...touched], ['@agentproto/driver'])
})

/** Lay out a throwaway workspace: `{ "rel/dir": packageJsonObject }`. */
function fixtureWorkspace(pkgs) {
  const root = mkdtempSync(join(tmpdir(), 'cs-coverage-'))
  for (const [dir, pj] of Object.entries(pkgs)) {
    mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, dir, 'package.json'), JSON.stringify(pj))
  }
  return root
}

test('workspacePackageDirs walks grouping dirs, stops at package dirs, skips node_modules/dist/dot-dirs', () => {
  const root = fixtureWorkspace({
    'packages/top': { name: '@agentproto/top' },
    'packages/group/nested': { name: '@agentproto/nested' },
    'packages/group/deeper/leaf': { name: '@agentproto/leaf' },
    'packages/top/templates/app': { name: '__APP__', private: true },
    'packages/top/node_modules/dep': { name: 'dep' },
    'packages/group/dist/x': { name: '@agentproto/built' },
    'packages/.hidden/x': { name: '@agentproto/hidden' },
    'packages/group/node_modules/y': { name: '@agentproto/vendored' },
    'packages/group/private-one': { name: '@agentproto/priv', private: true },
    'adapters/hermes': { name: '@agentproto/adapter-hermes' },
  })
  try {
    const dirs = workspacePackageDirs(root).map((p) => p.dir).sort()
    assert.deepEqual(dirs, [
      'adapters/hermes',
      'packages/group/deeper/leaf',
      'packages/group/nested',
      'packages/group/private-one',
      'packages/top',
    ])
    const map = publishablePackageMap(root)
    assert.deepEqual(Object.fromEntries(map), {
      'packages/top/': '@agentproto/top',
      'packages/group/nested/': '@agentproto/nested',
      'packages/group/deeper/leaf/': '@agentproto/leaf',
      'adapters/hermes/': '@agentproto/adapter-hermes',
    })
    const touched = changedPublishablePackages(
      ['packages/group/nested/src/a.ts', 'packages/group/deeper/leaf/package.json'],
      map,
      { filesOf: () => ['dist'] },
    )
    assert.deepEqual([...touched].sort(), ['@agentproto/leaf', '@agentproto/nested'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A workspace where most code is private and bundled into public packages:
// cli bundles runtime (devDependency), runtime pulls sandbox; billing-postgres
// is private and bundled by nothing.
const BUNDLED = {
  'packages/cli': { name: '@agentproto/cli', files: ['dist'], devDependencies: { '@agentproto/runtime': 'workspace:*' } },
  'packages/runtime': { name: '@agentproto/runtime', private: true, dependencies: { '@agentproto/sandbox': 'workspace:*' } },
  'packages/sandbox': { name: '@agentproto/sandbox', private: true },
  'packages/billing-postgres': { name: '@agentproto/billing-postgres', private: true },
  'adapters/codex': { name: '@agentproto/harness-codex', files: ['dist'], devDependencies: { '@agentproto/sandbox': 'workspace:*' } },
}

test('a src change in a private bundled package requires its bundle owners (the post-flip runtime fix)', () => {
  const root = fixtureWorkspace(BUNDLED)
  try {
    // Before this rule, a private package was skipped: a runtime fix needed no
    // changeset and the CLI that bundles it was never republished.
    const targets = changedReleaseTargets(['packages/runtime/src/spawn/session-spawn.ts'], { root })
    assert.deepEqual([...targets], ['@agentproto/cli'])
    // sandbox is reached through runtime (cli) and directly (harness-codex).
    const viaSandbox = changedReleaseTargets(['packages/sandbox/src/index.ts'], { root })
    assert.deepEqual([...viaSandbox].sort(), ['@agentproto/cli', '@agentproto/harness-codex'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('tests, docs and README of a private package, and a private package nothing bundles, need nothing', () => {
  const root = fixtureWorkspace(BUNDLED)
  try {
    const targets = changedReleaseTargets(
      [
        'packages/runtime/src/__tests__/spawn.test.ts',
        'packages/runtime/README.md',
        'packages/runtime/docs/notes.md',
        'packages/billing-postgres/src/store.ts',
      ],
      { root },
    )
    assert.equal(targets.size, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('public changes and private changes add up, without duplicates', () => {
  const root = fixtureWorkspace(BUNDLED)
  try {
    const targets = changedReleaseTargets(['packages/cli/src/cli.ts', 'packages/runtime/package.json'], { root })
    assert.deepEqual([...targets], ['@agentproto/cli'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('bundleOwnerMap / bundledPrivatePackageMap read the workspace graph', () => {
  const root = fixtureWorkspace(BUNDLED)
  try {
    const owners = bundleOwnerMap(root)
    assert.deepEqual(Object.fromEntries(owners), {
      '@agentproto/runtime': ['@agentproto/cli'],
      '@agentproto/sandbox': ['@agentproto/cli', '@agentproto/harness-codex'],
    })
    assert.deepEqual(Object.fromEntries(bundledPrivatePackageMap(root, owners)), {
      'packages/runtime/': '@agentproto/runtime',
      'packages/sandbox/': '@agentproto/sandbox',
    })
    assert.deepEqual(
      [...changedBundledPackages(['packages/sandbox/src/a.ts', 'packages/cli/src/b.ts'], bundledPrivatePackageMap(root, owners))],
      ['@agentproto/sandbox'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('isBundleAffecting: package.json and non-test src only', () => {
  assert.equal(isBundleAffecting('package.json'), true)
  assert.equal(isBundleAffecting('src/index.ts'), true)
  assert.equal(isBundleAffecting('src/__tests__/a.test.ts'), false)
  assert.equal(isBundleAffecting('README.md'), false)
  assert.equal(isBundleAffecting('CHANGELOG.md'), false)
  assert.equal(isBundleAffecting('docs/a.md'), false)
})
