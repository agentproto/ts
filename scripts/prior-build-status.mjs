#!/usr/bin/env node
/**
 * Prior-build lookup for ci.yml's `increment-guard` job.
 *
 *   node scripts/prior-build-status.mjs --sha <before> [--wait-seconds 900] [--poll-seconds 20]
 *
 * Prints ONE word on stdout: the conclusion of the "Build + test" check run
 * on <sha> (`success`, `failure`, `cancelled`, ...), or `none` when that commit
 * has no build at all, or `in_progress` when the wait ran out.
 *
 * Why it waits: a changeset-only follow-up commit is usually pushed a minute
 * after the code commit, while that commit's build is still running. The guard
 * used to read "no green build yet" and re-run the whole build for a diff that
 * cannot break it (36 PR runs in 8 days, ~41 job-minutes each). Now it waits
 * for the in-flight build of `before` and skips only if it ends green.
 *
 * Needs GH_TOKEN and GITHUB_REPOSITORY. Any API failure prints `unknown`: the
 * guard then runs the build, as it does for every uncertain case.
 */

import { fileURLToPath } from 'node:url'

export const AGGREGATE = 'Build + test'
const PIECE = /^(Build \+ test|Build packages|Type-check \+ repo gates|Tests \(\d+\/\d+\)|Storage contract \(Postgres\))$/

/**
 * Decide from the check runs of one commit.
 *
 * @param {{ name: string, status: string, conclusion: string | null, id: number }[]} checkRuns
 * @returns {string} a conclusion of the aggregate, `in_progress`, or `none`
 */
export function priorBuildState(checkRuns) {
  // Latest attempt per name (a re-run creates a new check run with a higher id).
  const latest = new Map()
  for (const run of checkRuns) {
    if (!PIECE.test(run.name)) continue
    const seen = latest.get(run.name)
    if (!seen || run.id > seen.id) latest.set(run.name, run)
  }
  if (latest.size === 0) return 'none'
  const aggregate = latest.get(AGGREGATE)
  if (aggregate && aggregate.status === 'completed') return aggregate.conclusion ?? 'unknown'
  const pieces = [...latest.values()].filter((r) => r.name !== AGGREGATE)
  if (pieces.some((r) => r.status !== 'completed')) return 'in_progress'
  // Every piece is done but the aggregate has not reported yet: a red piece
  // already decides it, an all-green set means it is about to turn green.
  if (pieces.some((r) => r.conclusion !== 'success' && r.conclusion !== 'skipped')) return 'failure'
  return 'in_progress'
}

async function fetchCheckRuns(repo, sha, token) {
  const runs = []
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(`https://api.github.com/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    })
    if (!res.ok) throw new Error(`check-runs ${res.status}`)
    const body = await res.json()
    runs.push(...body.check_runs)
    if (body.check_runs.length < 100) break
  }
  return runs
}

/**
 * Poll until the prior build is no longer running, or the wait runs out.
 * Injectable clock and fetch for the tests.
 *
 * @returns {Promise<string>} a conclusion, `none`, `in_progress` or `unknown`
 */
export async function waitForPriorBuild({ fetchRuns, waitSeconds, pollSeconds, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  const deadline = now() + waitSeconds * 1000
  let errors = 0
  for (;;) {
    let state
    try {
      state = priorBuildState(await fetchRuns())
      errors = 0
    } catch (err) {
      log(`[prior-build-status] ${err.message}`)
      if (++errors >= 5 || now() >= deadline) return 'unknown'
      state = 'in_progress'
    }
    if (state !== 'in_progress') return state
    if (now() >= deadline) return 'in_progress'
    log(`[prior-build-status] build still running, checking again in ${pollSeconds}s`)
    await sleep(pollSeconds * 1000)
  }
}

async function main(argv) {
  const arg = (flag, fallback) => {
    const i = argv.indexOf(flag)
    return i === -1 ? fallback : argv[i + 1]
  }
  const sha = arg('--sha')
  const repo = process.env.GITHUB_REPOSITORY
  const token = process.env.GH_TOKEN
  if (!sha || !repo || !token) {
    console.error('usage: GH_TOKEN=... GITHUB_REPOSITORY=o/r prior-build-status.mjs --sha <sha> [--wait-seconds N] [--poll-seconds N]')
    process.exit(2)
  }
  const state = await waitForPriorBuild({
    fetchRuns: () => fetchCheckRuns(repo, sha, token),
    waitSeconds: Number(arg('--wait-seconds', '900')),
    pollSeconds: Number(arg('--poll-seconds', '20')),
    log: (line) => console.error(line),
  })
  console.log(state)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2))
