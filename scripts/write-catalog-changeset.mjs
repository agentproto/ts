#!/usr/bin/env node
/**
 * Write the changeset the catalog-sync PR needs, deterministically.
 *
 * `changeset-check` (.github/workflows/ci.yml) fails any PR that touches a
 * publishable package without a changeset, and the sync PR always touches
 * `@agentproto/model-catalog`. Nothing was writing one — the agentic reviewer
 * that normally auto-generates changesets doesn't run on that bot-authored PR
 * — so it could never go green on its own.
 *
 * Unlike `scripts/auto-changeset.mjs` this needs no LLM: a catalog sync is
 * always the same shape (regenerated provider data → patch bump), and the set
 * of packages is read straight from the working-tree diff.
 *
 * Uses `changedReleaseTargets`, the SAME helper changeset-check uses, so
 * the set written here is exactly the set it will demand (a private package,
 * e.g. `model-catalog` once it is bundled, counts through its bundle owners),
 * including its rule that a package's shipped `files` entries are
 * publish-affecting: the
 * refreshed `packages/catalog-sync/snapshots/` ship in the tarball, so a
 * snapshot change bumps `@agentproto/catalog-sync` too. Test-only edits
 * (`src/` files under `__tests__/`, `*.test.*`) are not publish-affecting.
 *
 * Usage: node scripts/write-catalog-changeset.mjs [--out <path>] [--message <text>] [--bump <patch|minor|major>]
 * `--message` lets another bot (update-deps) reuse the same deterministic writer.
 * `--bump` (default `patch`) is for a bot whose change is not data-only: aip-sync
 * regenerates an exported schema, which is at least a minor.
 * Exit 0 always on success, including "nothing to write".
 */

import { execSync } from 'node:child_process'
import { writeFileSync, unlinkSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { changedReleaseTargets } from './check-changeset-coverage.mjs'

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

/**
 * The filename must diff as ADDED against origin/main: changeset-check
 * ("Changeset present?" in ci.yml) uses `git diff --diff-filter=A`. Always
 * sha-suffix rather than trying a plain name first (broke PR #1040, then
 * PR #1063 the same way one level deeper: a plain-name run swept and
 * rewrote a PREVIOUS sha-suffixed changeset still unconsumed on main —
 * same content, different name, and git's own rename detection turned that
 * delete+add into a Renamed entry, which --diff-filter=A also doesn't
 * count). A fresh sha every run means there is never a name collision to
 * detect in the first place.
 */
function defaultOutPath() {
  const sha = execSync('git rev-parse --short HEAD', {
    cwd: ROOT,
    encoding: 'utf8',
  }).trim()
  return `${ROOT}/.changeset/catalog-sync-auto-${sha}.md`
}

/** True if `relPath` (e.g. ".changeset/foo.md") exists, unchanged, on origin/main. */
function isOnOriginMain(relPath) {
  try {
    execSync(`git cat-file -e origin/main:${relPath}`, { cwd: ROOT, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const outFlag = process.argv.indexOf('--out')
const msgFlag = process.argv.indexOf('--message')
const MESSAGE =
  msgFlag !== -1
    ? process.argv[msgFlag + 1]
    : 'Sync generated catalog data from the pinned provider sources.'
const OUT = outFlag !== -1 ? process.argv[outFlag + 1] : defaultOutPath()
const bumpFlag = process.argv.indexOf('--bump')
const BUMP = bumpFlag !== -1 ? process.argv[bumpFlag + 1] : 'patch'
if (!['patch', 'minor', 'major'].includes(BUMP)) {
  console.error(`--bump must be patch, minor or major (got '${BUMP}')`)
  process.exit(2)
}

const changedFiles = execSync('git diff --name-only', {
  cwd: ROOT,
  encoding: 'utf8',
})
  .split('\n')
  .filter(Boolean)

const packages = [
  ...changedReleaseTargets(changedFiles, { root: ROOT }),
].sort()

if (packages.length === 0) {
  console.log('No publishable package drifted — no changeset needed.')
  process.exit(0)
}

// Sweep older bot-owned changesets (catalog-sync-auto*.md) from the working
// tree so suffixed names don't accumulate across sync runs on the SAME
// branch. Human-authored changesets are never touched — the prefix is the
// ownership contract. Critically, this only removes files this branch
// itself added in an earlier commit — a changeset that's still on
// origin/main (unconsumed from a previous, already-merged sync PR) is left
// alone. Deleting + recreating one of those with identical content is
// exactly what produced the Renamed-not-Added diff that broke #1040/#1063.
for (const name of readdirSync(`${ROOT}/.changeset`)) {
  if (!name.startsWith('catalog-sync-auto') || !name.endsWith('.md')) continue
  const relPath = `.changeset/${name}`
  const stale = `${ROOT}/${relPath}`
  if (stale === resolve(OUT)) continue
  if (isOnOriginMain(relPath)) continue
  unlinkSync(stale)
}

const frontmatter = packages.map((name) => `"${name}": ${BUMP}`).join('\n')
writeFileSync(
  OUT,
  `---\n${frontmatter}\n---\n\n${MESSAGE}\n`
)

console.log(`Changeset written to ${OUT} for: ${packages.join(', ')}`)
