import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  computeBundledPublic,
  parseNoExternal,
  pendingBumps,
  planBundledReleases,
  renderChangeset,
} from './bundled-release.mjs'
import { versionPackages } from '../version-packages.mjs'

const pub = (name, extra = {}) => ({ name, version: '1.0.0', ...extra })
const priv = (name, extra = {}) => ({ name, private: true, ...extra })
const ws = (...n) => Object.fromEntries(n.map((x) => [x, 'workspace:*']))
const cs = (obj) => `---\n${Object.entries(obj).map(([k, v]) => `"${k}": ${v}`).join('\n')}\n---\n\nNote\n`

const SDK_TSUP = `export default createTsupConfig({
  // comment with / and ]
  noExternal: [/^@agentproto\\//],
  external: [THIRD_PARTY, /^node:/],
})`

test('parseNoExternal reads strings, regexes and comments', () => {
  const p = parseNoExternal(`noExternal: [
    // "@agentproto/skipped",
    "@agentproto/runtime", 'x', /@modelcontextprotocol\\/sdk/, /* c */ /^@agentproto\\//,
  ],`)
  assert.equal(p.reliable, true)
  const hit = (n) => p.matchers.some((m) => m(n))
  assert.ok(hit('@agentproto/runtime') && hit('@agentproto/anything'))
  assert.ok(!hit('left-pad'))
})

test('parseNoExternal: none is empty, a variable is unreliable', () => {
  assert.deepEqual(parseNoExternal('export default {}'), { reliable: true, matchers: [] })
  assert.equal(parseNoExternal('noExternal: [],').matchers.length, 0)
  assert.equal(parseNoExternal('noExternal: BUNDLED,').reliable, false)
  assert.equal(parseNoExternal('noExternal: [...A, "x"]').reliable, false)
})

const WORKSPACE = [
  pub('@agentproto/sdk', { version: '0.1.1', devDependencies: ws('@agentproto/app-client', '@agentproto/harness', '@agentproto/pairing', '@agentproto/inner') }),
  pub('@agentproto/app-client'),
  pub('@agentproto/harness'),
  pub('@agentproto/pairing'),
  // listed in devDependencies for its tests only: noExternal: []
  pub('@agentproto/tested', { devDependencies: ws('@agentproto/app-client') }),
  // reached through a private package
  priv('@agentproto/inner', { dependencies: ws('@agentproto/viaprivate') }),
  pub('@agentproto/viaprivate'),
  pub('create-agentproto-app', { version: '0.5.0' }),
]
const TSUP = new Map([
  ['@agentproto/sdk', SDK_TSUP],
  ['@agentproto/tested', 'noExternal: [],'],
])

test('only real bundling counts: a test-only public devDependency does not', () => {
  const m = computeBundledPublic(WORKSPACE, TSUP)
  assert.deepEqual([...m.keys()], ['@agentproto/sdk'])
  assert.deepEqual([...m.get('@agentproto/sdk')].sort(), [
    '@agentproto/app-client',
    '@agentproto/harness',
    '@agentproto/pairing',
    '@agentproto/viaprivate',
  ])
})

test('an installed dependency is left to changesets', () => {
  const m = computeBundledPublic(
    [pub('@agentproto/sdk', { dependencies: ws('@agentproto/a'), devDependencies: ws('@agentproto/b') }), pub('@agentproto/a'), pub('@agentproto/b')],
    new Map([['@agentproto/sdk', SDK_TSUP]]),
  )
  assert.deepEqual([...m.get('@agentproto/sdk')], ['@agentproto/b'])
})

test('an unreadable tsup config falls back to the SDK only', () => {
  const sources = new Map([
    ['@agentproto/sdk', 'noExternal: ALL,'],
    ['@agentproto/tested', 'noExternal: ALL,'],
  ])
  const m = computeBundledPublic(WORKSPACE, sources)
  assert.deepEqual([...m.keys()], ['@agentproto/sdk'])
})

test('a patch of a bundled package patches the SDK', () => {
  const added = planBundledReleases({ pkgs: WORKSPACE, tsupSources: TSUP, changesets: [cs({ '@agentproto/harness': 'patch' })] })
  assert.deepEqual(added.map((a) => [a.name, a.bump]), [['@agentproto/sdk', 'patch']])
})

test('a bundler with its own changeset is left alone', () => {
  const added = planBundledReleases({
    pkgs: WORKSPACE,
    tsupSources: TSUP,
    changesets: [cs({ '@agentproto/harness': 'minor' }), cs({ '@agentproto/sdk': 'patch' })],
  })
  assert.deepEqual(added, [])
})

test('a major of a bundled package makes the SDK minor, and create-agentproto-app gets a patch', () => {
  const added = planBundledReleases({ pkgs: WORKSPACE, tsupSources: TSUP, changesets: [cs({ '@agentproto/app-client': 'major' })] })
  assert.deepEqual(added.map((a) => [a.name, a.bump]), [['@agentproto/sdk', 'minor'], ['create-agentproto-app', 'patch']])
})

test('an SDK minor from a changeset also patches create-agentproto-app; a patch does not', () => {
  const run = (bump) => planBundledReleases({ pkgs: WORKSPACE, tsupSources: TSUP, changesets: [cs({ '@agentproto/sdk': bump })] })
  assert.deepEqual(run('minor').map((a) => a.name), ['create-agentproto-app'])
  assert.deepEqual(run('major').map((a) => a.name), ['create-agentproto-app'])
  assert.deepEqual(run('patch'), [])
})

test('create-agentproto-app with its own changeset is not added again', () => {
  const added = planBundledReleases({
    pkgs: WORKSPACE,
    tsupSources: TSUP,
    changesets: [cs({ '@agentproto/sdk': 'minor', 'create-agentproto-app': 'patch' })],
  })
  assert.deepEqual(added, [])
})

test('a bundler of a bundler is reached', () => {
  const pkgs = [
    pub('@agentproto/top', { devDependencies: ws('@agentproto/sdk') }),
    ...WORKSPACE,
  ]
  const added = planBundledReleases({
    pkgs,
    tsupSources: new Map([...TSUP, ['@agentproto/top', 'noExternal: ["@agentproto/sdk"],']]),
    changesets: [cs({ '@agentproto/harness': 'patch' })],
  })
  assert.deepEqual(added.map((a) => a.name), ['@agentproto/sdk', '@agentproto/top'])
})

test('a second run over the first run result adds nothing', () => {
  const input = { pkgs: WORKSPACE, tsupSources: TSUP, changesets: [cs({ '@agentproto/app-client': 'major' })] }
  const first = planBundledReleases(input)
  const again = planBundledReleases({ ...input, changesets: [...input.changesets, renderChangeset(first)] })
  assert.deepEqual(again, [])
})

test('pending changesets as on main: harness/cli/runtime/app-client/workflow without the SDK', () => {
  const pkgs = [
    ...WORKSPACE,
    pub('@agentproto/cli', { devDependencies: ws('@agentproto/runtime') }),
    pub('@agentproto/runtime'),
    pub('@agentproto/workflow'),
    pub('@agentproto/adapter-opencode'),
  ]
  pkgs.find((p) => p.name === '@agentproto/sdk').devDependencies = ws('@agentproto/app-client', '@agentproto/harness', '@agentproto/workflow')
  const changesets = [
    cs({ '@agentproto/adapter-opencode': 'patch', '@agentproto/harness': 'minor', '@agentproto/cli': 'minor', '@agentproto/runtime': 'minor' }),
    cs({ '@agentproto/app-client': 'patch', '@agentproto/workflow': 'patch' }),
  ]
  const added = planBundledReleases({ pkgs, tsupSources: TSUP, changesets })
  assert.deepEqual(added.map((a) => [a.name, a.bump]), [['@agentproto/sdk', 'patch']])
  assert.match(added[0].because, /app-client, @agentproto\/harness, @agentproto\/workflow/)
})

test('pendingBumps keeps the highest bump and renderChangeset has one frontmatter block', () => {
  assert.equal(pendingBumps([cs({ a: 'patch' }), cs({ a: 'major' }), cs({ a: 'minor' })]).get('a'), 'major')
  assert.equal(renderChangeset([]), null)
  const md = renderChangeset([{ name: '@agentproto/sdk', bump: 'patch', because: 'it bundles x' }])
  assert.equal(md.match(/^---$/gm).length, 2)
  assert.match(md, /"@agentproto\/sdk": patch/)
})

test('versionPackages writes the changeset once, from the files on disk', () => {
  const root = mkdtempSync(join(tmpdir(), 'bundled-'))
  mkdirSync(join(root, '.changeset'))
  for (const [dir, pkg, tsup] of [
    ['packages/sdk', { name: '@agentproto/sdk', version: '0.1.1', devDependencies: ws('@agentproto/harness') }, SDK_TSUP],
    ['packages/harness', { name: '@agentproto/harness', version: '1.0.0' }, null],
  ]) {
    mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, dir, 'package.json'), JSON.stringify(pkg))
    if (tsup) writeFileSync(join(root, dir, 'tsup.config.ts'), tsup)
  }
  writeFileSync(join(root, '.changeset/fix.md'), cs({ '@agentproto/harness': 'patch' }))
  writeFileSync(join(root, '.changeset/README.md'), '# readme')
  const logs = []
  const opts = { run: () => 0, runtimeVersion: () => '1', log: (l) => logs.push(l), root }
  versionPackages(opts)
  assert.deepEqual(readdirSync(join(root, '.changeset')).sort(), ['README.md', 'bundled-release-propagation.md', 'fix.md'])
  assert.match(readFileSync(join(root, '.changeset/bundled-release-propagation.md'), 'utf8'), /"@agentproto\/sdk": patch/)
  const before = logs.length
  versionPackages(opts)
  assert.equal(logs.filter((l) => l.startsWith('Bundled release')).length, 1)
  assert.ok(before >= 1)
})

const CHAIN = (middleBundled) => ({
  pkgs: [
    pub('@agentproto/sdk', { version: '0.1.1', devDependencies: ws('@agentproto/mid') }),
    pub('@agentproto/mid', { dependencies: ws('@agentproto/leaf') }),
    pub('@agentproto/leaf'),
  ],
  tsupSources: new Map([['@agentproto/sdk', middleBundled ? SDK_TSUP : 'noExternal: ["@agentproto/leaf"],']]),
  changesets: [cs({ '@agentproto/leaf': 'patch' })],
})

test('the walk goes on through a bundled public package: a change to the transitive one releases the bundler', () => {
  const input = CHAIN(true)
  assert.deepEqual([...computeBundledPublic(input.pkgs, input.tsupSources).get('@agentproto/sdk')].sort(), [
    '@agentproto/leaf',
    '@agentproto/mid',
  ])
  assert.deepEqual(planBundledReleases(input).map((a) => a.name), ['@agentproto/sdk'])
})

test('the walk stops at a public package that stays external', () => {
  const input = CHAIN(false)
  assert.deepEqual(planBundledReleases(input), [])
})

test('a bundler installed dependency is not walked through', () => {
  const input = CHAIN(true)
  input.pkgs[0].dependencies = ws('@agentproto/mid')
  assert.deepEqual(planBundledReleases(input), [])
})
