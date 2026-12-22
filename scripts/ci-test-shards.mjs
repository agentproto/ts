#!/usr/bin/env node
/**
 * Split the workspace's test suites into N balanced CI shards.
 *
 *   node scripts/ci-test-shards.mjs --shard 2 --of 4
 *
 * Prints one `--filter=<package>` argument per line for that shard, ready to
 * splice into `turbo run build …`. A shard does two test runs, each with its
 * own list:
 *
 *   --split   the SPLIT packages. They are in EVERY shard; the shard runs only
 *             its slice of their test files (`--vitest-shard` prints the
 *             vitest `--shard=k/N` argument to pass along).
 *   --rest    this shard's share of every other package under packages/** and
 *             adapters/** that defines a `test` script. Each lands in exactly
 *             one shard, so adding a package needs no CI edit: unknown
 *             packages get DEFAULT_WEIGHT and are spread by the same pass.
 *
 *   node scripts/ci-test-shards.mjs --shard 2 --of 4 --extras
 *
 * `--extras` prints the `--filter`s of packages a shard's tests need BUILT but
 * that are not in its dependency graph (see BUILD_EXTRAS): the old single job
 * built the whole workspace, so nothing had to say so out loud.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Seconds per package on a CI runner (full run of main, 2026-12-22), for the
 * packages at 20 s or more. Only the relative order matters, and a stale entry
 * costs balance, never correctness. SPLIT packages have no weight: every shard
 * carries the same share of them.
 */
export const DEFAULT_WEIGHT = 5 // median test-task duration across the workspace

export const WEIGHTS = {
  '@agentproto/worktree': 78,
  'agentproto-vscode': 73,
  '@agentproto/harness': 69,
  '@agentproto/sandbox-instabox': 66,
  '@agentproto/apps': 64,
  '@agentproto/pairing': 64,
  '@agentproto/adapter-mastra-agent': 61,
  '@agentproto/corpus-cli': 60,
  '@agentproto/corpus': 58,
  '@agentproto/acp': 51,
  '@agentproto/app': 50,
  '@agentproto/adapter-browser-chrome': 49,
  '@agentproto/pr-outcome': 45,
  '@agentproto/collect': 43,
  '@agentproto/pairing-host': 43,
  '@agentproto/catalog-sync': 37,
  '@agentproto/sandbox-computer': 37,
  '@agentproto/billing': 35,
  '@agentproto/collect-cli': 35,
  '@agentproto/model-catalog': 34,
  '@agentproto/adapter-pi': 28,
  '@agentproto/review': 28,
  '@agentproto/voice': 28,
  '@agentproto/auth': 27,
  '@agentproto/inference-endpoint': 27,
  '@agentproto/sentinel': 26,
  '@agentproto/adapter-opencode': 24,
  '@agentproto/adapter-knowledge-files': 23,
  '@agentproto/adapter-mastra-controller': 22,
  '@agentproto/eval': 22,
  '@agentproto/guardpoint': 22,
  '@agentproto/skill-pack-agentproto': 20,
}

/**
 * Packages too heavy for one shard, split by test FILE over ALL the shards
 * with vitest's own `--shard=k/N`. On 2026-12-22 runtime took 1200 to 1440 s
 * and cli 550 to 590 s, against 160 s of other tests per shard: giving them
 * dedicated shards made those shards run for 11 to 14 min while the others
 * finished in 2 to 3. An equal slice in every shard stays balanced as they
 * grow, and on a PR too, where `--affected` empties most of the rest but keeps
 * these two (cli depends on runtime, which depends on most of the graph).
 */
export const SPLIT = ['@agentproto/cli', '@agentproto/runtime']

/**
 * Packages a tested package's suite loads from `dist/` WITHOUT declaring a
 * dependency on them, so `turbo`'s `^build` never builds them in a shard.
 * Keyed by the tested package; each entry is built (unscoped by `--affected`,
 * since a cache hit is cheap and the suite needs it whether or not it changed)
 * in any shard that runs that package.
 */
export const BUILD_EXTRAS = {
  // resolve.test.ts "resolves jcode": workspace-local adapter resolution reads
  // adapters/jcode/dist; jcode is deliberately not a dependency of the cli.
  '@agentproto/cli': ['@agentproto/adapter-jcode'],
  // panel-bridge.roundtrip.test.ts imports ../../../apps/src/panel-bridge.ts by
  // relative path; panel-bridge.ts imports @agentproto/app-client/display-mode,
  // which needs app-client's built dist/. apps is deliberately not a dependency
  // of mcp-app-host, so turbo's ^build never reaches it in a shard — building
  // apps pulls app-client (and the rest of its ^build chain) with it.
  '@agentproto/mcp-app-host': ['@agentproto/apps'],
}

/** Extra build targets for one shard's packages (see BUILD_EXTRAS), sorted and deduped. */
export function buildExtras(shardNames, extras = BUILD_EXTRAS) {
  return [...new Set(shardNames.flatMap((n) => extras[n] ?? []))].sort()
}

/**
 * Longest-processing-time-first greedy partition. Deterministic: ties on
 * weight break by name, ties on shard load break by lowest shard index.
 *
 * @param {string[]} names
 * @param {number} count
 * @param {Record<string, number>} [weights]
 * @returns {string[][]} `count` shards, each sorted by name
 */
export function partition(names, count, weights = WEIGHTS) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`shard count must be a positive integer (got ${count})`)
  const weightOf = (n) => weights[n] ?? DEFAULT_WEIGHT
  const ordered = [...new Set(names)].sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b))
  const shards = Array.from({ length: count }, () => ({ load: 0, names: [] }))
  for (const name of ordered) {
    const lightest = shards.reduce((best, s) => (s.load < best.load ? s : best))
    lightest.names.push(name)
    lightest.load += weightOf(name)
  }
  return shards.map((s) => s.names.sort())
}

/**
 * Full plan: for each shard, the vitest runs it does. First its slice of the
 * SPLIT packages, then its share of all the others (`partition`), whole. The
 * two cannot be one command: the `--shard` argument would reach every package.
 * SPLIT packages absent from `names` are left out.
 *
 * @returns {{ names: string[], vitestShard: string | null }[][]}
 */
export function plan(names, count, weights = WEIGHTS, split = SPLIT) {
  const sliced = split.filter((n) => names.includes(n)).sort()
  const rest = partition(names.filter((n) => !split.includes(n)), count, weights)
  return rest.map((r, i) => [
    { names: sliced, vitestShard: `--shard=${i + 1}/${count}` },
    { names: r, vitestShard: null },
  ])
}

/** Workspace packages the CI gate covers (packages/** + adapters/**) that define a `test` script. */
export function listTestedPackages(root) {
  const raw = execFileSync('pnpm', ['ls', '-r', '--depth', '-1', '--json'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  })
  const covered = ['packages', 'adapters'].map((d) => join(root, d) + sep)
  return JSON.parse(raw)
    .filter((p) => p.name && p.path && covered.some((c) => p.path.startsWith(c)))
    .filter((p) => {
      const manifest = join(p.path, 'package.json')
      return existsSync(manifest) && Boolean(JSON.parse(readFileSync(manifest, 'utf8')).scripts?.test)
    })
    .map((p) => p.name)
}

function main(argv) {
  const arg = (flag) => {
    const i = argv.indexOf(flag)
    return i === -1 ? undefined : Number.parseInt(argv[i + 1], 10)
  }
  const shard = arg('--shard')
  const of = arg('--of')
  if (!Number.isInteger(shard) || !Number.isInteger(of) || shard < 1 || shard > of) {
    console.error('usage: ci-test-shards.mjs --shard <1..N> --of <N> [--split | --rest | --vitest-shard | --extras]')
    process.exit(2)
  }
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
  const names = listTestedPackages(root)
  if (names.length === 0) {
    console.error('ci-test-shards: found no workspace packages with a test script — refusing to emit an empty shard')
    process.exit(1)
  }
  const [split, rest] = plan(names, of)[shard - 1]
  if (argv.includes('--vitest-shard')) {
    console.log(split.vitestShard)
    return
  }
  const all = [...split.names, ...rest.names]
  if (argv.includes('--extras')) {
    for (const name of buildExtras(all)) console.log(`--filter=${name}`)
    return
  }
  const out = argv.includes('--split') ? split.names : argv.includes('--rest') ? rest.names : all
  // No filter at all would make the caller run the whole workspace.
  if (out.length === 0) {
    console.error('ci-test-shards: empty package list, refusing to emit no filter')
    process.exit(1)
  }
  for (const name of out) console.log(`--filter=${name}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
