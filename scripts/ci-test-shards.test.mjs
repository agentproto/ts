import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { BUILD_EXTRAS, DEFAULT_WEIGHT, SPLIT, WEIGHTS, buildExtras, listTestedPackages, partition, plan } from './ci-test-shards.mjs'

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')

const names = [...SPLIT, ...Object.keys(WEIGHTS), ...Array.from({ length: 40 }, (_, i) => `@agentproto/pkg-${String(i).padStart(2, '0')}`)]

test('every package lands in exactly one shard', () => {
  const shards = partition(names, 4)
  const flat = shards.flat()
  assert.equal(flat.length, names.length)
  assert.deepEqual([...flat].sort(), [...names].sort())
})

test('a heavy package never shares a shard with another heavy one when shards allow', () => {
  const heavy = ['agentproto-vscode', '@agentproto/worktree', '@agentproto/harness', '@agentproto/sandbox-instabox']
  const shards = partition(names, 4)
  for (const h of heavy) {
    const holders = shards.filter((s) => s.includes(h))
    assert.equal(holders.length, 1)
    assert.equal(holders[0].filter((n) => heavy.includes(n)).length, 1, `${h} shares a shard with another heavy package`)
  }
})

test('shard loads stay within the heaviest single package of each other', () => {
  const weightOf = (n) => WEIGHTS[n] ?? DEFAULT_WEIGHT
  const loads = partition(names, 4).map((s) => s.reduce((sum, n) => sum + weightOf(n), 0))
  const heaviest = Math.max(...names.map(weightOf))
  assert.ok(Math.max(...loads) - Math.min(...loads) <= heaviest, `loads ${loads.join('/')} spread past ${heaviest}`)
})

test('unknown packages fall back to DEFAULT_WEIGHT instead of failing', () => {
  const shards = partition(['brand-new-pkg', '@agentproto/worktree'], 2)
  assert.equal(shards.flat().length, 2)
  assert.notDeepEqual(shards[0], shards[1])
})

test('is deterministic and ignores input order and duplicates', () => {
  const a = partition(names, 3)
  const b = partition([...names].reverse().concat(names.slice(0, 5)), 3)
  assert.deepEqual(a, b)
})

test('more shards than packages leaves the extras empty, never drops a package', () => {
  const shards = partition(['a', 'b'], 4)
  assert.equal(shards.length, 4)
  assert.equal(shards.flat().length, 2)
})

test('rejects a non-positive shard count', () => {
  assert.throws(() => partition(names, 0), /positive integer/)
})

test('the shard running the cli also builds the adapter its jcode smoke test loads', () => {
  const shards = partition(names, 4)
  const holder = shards.find((s) => s.includes('@agentproto/cli'))
  assert.deepEqual(buildExtras(holder), ['@agentproto/adapter-jcode'])
  for (const s of shards.filter((s) => s !== holder)) assert.deepEqual(buildExtras(s), [])
})

test('buildExtras dedupes targets shared by several tested packages', () => {
  assert.deepEqual(buildExtras(['a', 'b', 'c'], { a: ['x', 'y'], b: ['y'] }), ['x', 'y'])
})

test('BUILD_EXTRAS and SPLIT only name packages that exist in the workspace', async () => {
  const { execFileSync } = await import('node:child_process')
  const all = new Set(JSON.parse(execFileSync('pnpm', ['ls', '-r', '--depth', '-1', '--json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })).map((p) => p.name))
  for (const name of SPLIT) assert.ok(all.has(name), `${name} (SPLIT) is not a workspace package`)
  for (const [tested, extras] of Object.entries(BUILD_EXTRAS)) {
    assert.ok(all.has(tested), `${tested} is not a workspace package`)
    for (const e of extras) assert.ok(all.has(e), `${e} (extra of ${tested}) is not a workspace package`)
  }
})

test('plan runs every split package in all its slices, and every other package once, whole', () => {
  const p = plan(names, 5)
  assert.equal(p.length, 5)
  p.forEach(([split, rest], i) => {
    assert.deepEqual(split, { names: [...SPLIT].sort(), vitestShard: `--shard=${i + 1}/5` })
    assert.equal(rest.vitestShard, null)
  })
  const rest = p.flatMap(([, r]) => r.names)
  assert.deepEqual([...rest].sort(), names.filter((n) => !SPLIT.includes(n)).sort())
})

test('plan leaves out a split package that has no test script', () => {
  const p = plan(['a', 'b', '@agentproto/cli'], 2)
  for (const [split] of p) assert.deepEqual(split.names, ['@agentproto/cli'])
  assert.deepEqual(p.flatMap(([, r]) => r.names).sort(), ['a', 'b'])
})

// Seconds measured on CI runners on 2026-12-22. Each affected-only PR that
// touched runtime ran exactly these packages; run 51188654321 had shards of
// 14.3, 12.4, 3.0, 1.9 and 11.4 min.
const PR_SECONDS = {
  '@agentproto/runtime': 1443,
  '@agentproto/cli': 592,
  'agentproto-vscode': 83,
  '@agentproto/adapter-mastra-agent': 60,
  '@agentproto/pairing': 56,
  '@agentproto/skill-pack-agentproto': 29,
  '@agentproto/pair-page': 13,
  '@agentproto/pr-outcome': 12,
}
// The full run of main: the weights are its measured seconds.
const MAIN_SECONDS = { ...WEIGHTS, '@agentproto/runtime': 1201, '@agentproto/cli': 551 }

/** Test seconds per shard. A sliced run costs its fraction of each package. */
function loads(shards, secondsOf) {
  return shards.map((shard) =>
    [shard].flat().reduce((sum, run) => {
      const slices = run.vitestShard ? Number(run.vitestShard.split('/')[1]) : 1
      return sum + run.names.reduce((s, n) => s + secondsOf(n) / slices, 0)
    }, 0),
  )
}

for (const [label, secondsOf] of [
  ['an affected-only PR touching runtime', (n) => PR_SECONDS[n] ?? 0],
  ['a full run of main', (n) => MAIN_SECONDS[n] ?? DEFAULT_WEIGHT],
]) {
  test(`the 5 shards take about the same time on ${label}`, () => {
    const l = loads(plan(listTestedPackages(root), 5), secondsOf).map(Math.round)
    const mean = l.reduce((a, b) => a + b, 0) / l.length
    assert.ok(Math.max(...l) <= mean * 1.25, `loads ${l.join('/')} s: the longest is over 125% of the mean ${Math.round(mean)} s`)
  })
}
