#!/usr/bin/env node
/**
 * Reconciles git tags + GitHub Releases against what's actually published to
 * npm, for every public workspace package.
 *
 * changesets/action pushes one git tag per published package, sequentially,
 * in a single burst. Pushing ~100 tags back-to-back in a few seconds has hit
 * GitHub's ref-write path hard enough to reject a chunk of them with
 * "fatal error in commit_refs" (2026-07-16, the #289 release: 15 of 98 tag
 * pushes rejected — a transient, GitHub-side error, not a bug in what we're
 * pushing). changesets/action then exits non-zero, which fails the whole
 * "Version or publish" step and skips everything after it in the same job
 * — the VS Code extension publish, the release notes, the docs-drift check
 * — even though every package had already published to npm successfully
 * (verified live: @agentproto/skill@0.2.0 was on the registry despite its
 * tag push failing).
 *
 * This script is the fix: for every non-private workspace package, compare
 * its expected tag (`<name>@<version>`, changesets' own naming) against
 * what's actually on the remote. A tag that's already there is left alone
 * — this makes the script idempotent, so running it after a fully
 * successful release finds nothing to do and exits clean. A missing tag is
 * only recreated if the version is confirmed live on the npm registry
 * (never invent a release for something that didn't actually publish); the
 * push is retried with backoff since the failure mode above is transient.
 * On a successful recreate, it also creates the matching GitHub Release
 * (skipped if one already exists) using the package's own CHANGELOG.md
 * entry for that version, matching changesets/action's own format.
 *
 * The Release workflow's publish job also uses it as THE tagger: `changeset
 * publish` there only tags locally, and this script pushes the tags and
 * creates the GitHub releases (`--after-publish` logs those without a
 * warning, since they are expected).
 *
 * Registry lag: npm can take minutes to show a version it accepted. Release
 * run 47137007411 (2026-12-03) published at 15:28-15:30, but
 * @agentproto/runtime@6.11.0 only read as live at 15:37; this script, checking
 * each package once, had passed it at 15:36 and skipped it as "not on npm",
 * so 31 published versions were left without a tag. With --packages-file (the
 * `name@version` list the publish worked from), a version from that list that
 * reads missing is re-checked for a few rounds before it counts as missing,
 * and is then reported instead of skipped silently. Versions outside the list
 * are checked once, as before.
 *
 * Tagging: the tag is annotated, so git needs a committer identity. The
 * workflow sets one in its Publish step, which is skipped when a preflight
 * fails; this script falls back to the github-actions bot identity when none
 * is configured, reuses a local tag that `changeset publish` already created,
 * and reports a failed `git tag` with git's own error instead of pushing a tag
 * that does not exist (runs 47146770641 onwards: three "src refspec ... does
 * not match any" retries per package, the real error hidden).
 *
 * Usage:
 *   node scripts/reconcile-release-tags.mjs
 *   node scripts/reconcile-release-tags.mjs --dry-run
 *   node scripts/reconcile-release-tags.mjs --after-publish [--packages-file <file>]
 *
 * Env:
 *   GH_TOKEN or GITHUB_TOKEN — required (gh CLI + git push over https)
 *   RECONCILE_SETTLE_ROUNDS / RECONCILE_SETTLE_MS — registry-lag re-checks for
 *     the --packages-file versions (default 20 rounds, 30 s apart)
 *
 * Exit codes:
 *   0 — nothing to do, or everything missing was successfully recovered
 *   1 — at least one missing tag could not be recovered (tag creation or push
 *       failed), or a version from --packages-file never showed up on npm
 *
 * Writes `recovered=true|false` to $GITHUB_OUTPUT when that env var is set
 * (true iff at least one tag was actually recreated this run) — downstream
 * workflow steps can OR this into their own gate so a transient tag-push
 * failure never again cascades into skipping the rest of the release.
 */

import { execSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, appendFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { parseVersionList, versionState } from './check-npm-published.mjs'

export const BOT_NAME = 'github-actions[bot]'
export const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'

/** A non-negative integer from `raw`, or `fallback` when unset or malformed (a NaN would silently disable the re-checks). */
export function envCount(raw, fallback) {
  if (raw == null || String(raw).trim() === '') return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

const SETTLE_ROUNDS = envCount(process.env.RECONCILE_SETTLE_ROUNDS, 20)
const SETTLE_MS = envCount(process.env.RECONCILE_SETTLE_MS, 30_000)

function sh(cmd, opts = {}) {
  return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })
}

export function trySh(cmd, opts = {}) {
  try {
    return { ok: true, out: sh(cmd, opts) }
  } catch (err) {
    return { ok: false, out: (err.stdout || '') + (err.stderr || err.message || '') }
  }
}

function workspacePackageDirs() {
  const dirs = []
  for (const base of ['packages', 'adapters']) {
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(base, entry.name)
      if (existsSync(path.join(dir, 'package.json'))) dirs.push(dir)
    }
  }
  return dirs
}

/** Public, changesets-versioned workspace packages: [{ dir, name, version }]. */
function releasablePackages() {
  const out = []
  for (const dir of workspacePackageDirs()) {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
    if (pkg.private) continue
    // No CHANGELOG.md means changesets has never versioned this package —
    // e.g. packages/agentproto-placeholder, a manually-published npm
    // name-squat with no release history. Not ours to tag.
    if (!existsSync(path.join(dir, 'CHANGELOG.md'))) continue
    out.push({ dir, name: pkg.name, version: pkg.version })
  }
  return out
}

function changelogSection(dir, version) {
  const changelogPath = path.join(dir, 'CHANGELOG.md')
  if (!existsSync(changelogPath)) return ''
  const lines = readFileSync(changelogPath, 'utf8').split('\n')
  let start = -1
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    if (start === -1 && lines[i].trim() === `## ${version}`) {
      start = i + 1
      continue
    }
    if (start !== -1 && /^## /.test(lines[i])) {
      end = i
      break
    }
  }
  return start === -1 ? '' : lines.slice(start, end).join('\n').trim()
}

/**
 * Makes sure the annotated tag exists locally. Reuses one `changeset publish`
 * already created; otherwise creates it on HEAD, with the bot identity when
 * git has none configured (the Publish step that sets it may have been
 * skipped). Returns { ok, created, error }.
 */
export function ensureLocalTag(tag, run = trySh) {
  if (run(`git rev-parse -q --verify "refs/tags/${tag}"`).ok) return { ok: true, created: false }
  const hasIdentity = run('git config user.name').ok && run('git config user.email').ok
  const identity = hasIdentity ? '' : `-c user.name="${BOT_NAME}" -c user.email="${BOT_EMAIL}" `
  const res = run(`git ${identity}tag -a "${tag}" -m "${tag}" HEAD`)
  if (!res.ok) return { ok: false, created: false, error: res.out.trim() }
  return { ok: true, created: true }
}

/**
 * Which `candidates` are live on npm. Versions in `settle` (the ones this run
 * published) that read missing are re-checked `rounds` times, `waitMs` apart,
 * since npm can show a fresh version minutes after accepting it; the rest are
 * checked once. `onLive` fires as soon as a version reads live, so tagging
 * overlaps the wait. Returns { live, missing, unknown } as `name@version` keys.
 */
export async function findLive(
  candidates,
  { settle = new Set(), stateOf, rounds = SETTLE_ROUNDS, waitMs = SETTLE_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, onLive = async () => {} } = {},
) {
  const live = []
  const unknown = []
  let todo = candidates
  for (let round = 0; todo.length > 0; round++) {
    if (round > 0) {
      log(`  ${todo.length} published version(s) not visible on npm yet, re-checking in ${Math.round(waitMs / 1000)}s (${round}/${rounds}, registry lag)`)
      await sleep(waitMs)
    }
    const next = []
    for (const c of todo) {
      const key = `${c.name}@${c.version}`
      const state = await stateOf(c)
      if (state === 'published') {
        live.push(key)
        await onLive(c)
      } else if (settle.has(key) && round < rounds) {
        next.push(c)
      } else if (state === 'unknown') {
        unknown.push(key)
      }
    }
    todo = next
  }
  const missing = candidates.map((c) => `${c.name}@${c.version}`).filter((k) => settle.has(k) && !live.includes(k) && !unknown.includes(k))
  return { live, missing, unknown }
}

/**
 * Tags, pushes and releases one version that is live on npm. Returns
 * 'recovered' | 'failed' | 'dry-run'.
 */
export async function tagAndRelease(c, { dryRun = false, afterPublish = false, run = trySh, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, readNotes = changelogSection } = {}) {
  const tag = `${c.name}@${c.version}`
  log(afterPublish ? `${tag} is live on npm: tagging and releasing` : `::warning::${tag} missing on remote despite being live on npm — recreating`)
  if (dryRun) {
    log(`  (dry-run) would tag + push + release ${tag}`)
    return 'dry-run'
  }

  const local = ensureLocalTag(tag, run)
  if (!local.ok) {
    log(`::error::could not create the tag ${tag}: ${local.error}`)
    return 'failed'
  }

  let pushed = false
  for (let attempt = 1; attempt <= 3; attempt++) {
    const push = run(`git push origin "refs/tags/${tag}"`)
    if (push.ok) {
      pushed = true
      break
    }
    log(`  push attempt ${attempt}/3 failed for ${tag}: ${push.out.trim()}`)
    if (attempt < 3) await sleep(attempt * 5000)
  }
  if (!pushed) {
    log(`::error::failed to push ${tag} after 3 attempts — needs manual attention`)
    return 'failed'
  }

  if (run(`gh release view "${tag}"`).ok) return 'recovered'
  const notesFile = `/tmp/release-notes-${c.name.replace(/[^a-z0-9]/gi, '-')}.md`
  writeFileSync(notesFile, readNotes(c.dir, c.version))
  const release = run(`gh release create "${tag}" --title "${tag}" --notes-file "${notesFile}"`)
  if (!release.ok) log(`::warning::tag ${tag} pushed, but release creation failed: ${release.out.trim()}`)
  return 'recovered'
}

/**
 * Reconciles `packages` ([{ dir, name, version }]). `published` is the list
 * of `name@version` this run published (the registry-lag set). Returns
 * { recovered, hadFailure }.
 */
export async function reconcile(packages, { published = [], dryRun = false, afterPublish = false, run = trySh, stateOf, sleep, log = console.log, rounds, waitMs, readNotes } = {}) {
  const candidates = packages.filter((c) => !run(`git ls-remote --exit-code --tags origin "refs/tags/${c.name}@${c.version}"`).ok)
  let recovered = false
  let hadFailure = false
  const { missing, unknown } = await findLive(candidates, {
    settle: new Set(published),
    stateOf: stateOf ?? (async (c) => (await versionState(c)).state),
    rounds,
    waitMs,
    sleep,
    log,
    onLive: async (c) => {
      const outcome = await tagAndRelease(c, { dryRun, afterPublish, run, sleep, log, readNotes })
      if (outcome === 'recovered') recovered = true
      if (outcome === 'failed') hadFailure = true
    },
  })
  for (const key of missing) {
    log(`::error::${key} was in this run's publish list but is still not on npm: not tagged. Once npm shows it, re-run the Release workflow to tag it.`)
    hadFailure = true
  }
  for (const key of unknown) log(`::warning::could not tell whether ${key} is on npm: not tagged this run`)
  return { recovered, hadFailure }
}

async function main() {
  const args = process.argv.slice(2)
  const fileIdx = args.indexOf('--packages-file')
  const file = fileIdx >= 0 ? args[fileIdx + 1] : null
  if (fileIdx >= 0 && !(file && existsSync(file))) {
    console.log(`::warning::--packages-file ${file ?? '(no path)'} not found: versions npm has not shown yet will be skipped, not waited for`)
  }
  const published = file && existsSync(file) ? parseVersionList(readFileSync(file, 'utf8')).map((v) => `${v.name}@${v.version}`) : []

  const { recovered, hadFailure } = await reconcile(releasablePackages(), {
    published,
    dryRun: args.includes('--dry-run'),
    // The Release workflow's publish job tags through this script on purpose
    // (`changeset publish` only tags locally), so a missing tag right after a
    // publish is expected there: log it plainly instead of warning on every
    // package of the release.
    afterPublish: args.includes('--after-publish'),
  })

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `recovered=${recovered}\n`)
  }

  process.exit(hadFailure ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
