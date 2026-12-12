#!/usr/bin/env node
/**
 * Does this commit carry the changeset it owes?
 *
 * One rule, two callers in `.github/workflows/ci.yml`:
 *
 * - the `pr-checks` job's "Check for changeset" step (the gate);
 * - the review job's "Post explicit statuses on PR HEAD" step, which mirrors
 *   the answer as the "Changeset present?" commit status.
 *
 * The mirror used to post `success` unconditionally. It read green on a head
 * that owed a changeset and had none (the reviewer's changeset is withheld on
 * a red build, and a bot that rebuilds its branch drops the reviewer's
 * commit), while the gate on the same commit was red. Both now run this.
 *
 * A changeset is owed when a changed `packages/**` / `adapters/**` path
 * reaches the published npm surface (`list-published-changes.mjs`); it is
 * present when the branch ADDS a `.changeset/*.md` against the base.
 *
 * Usage: PR_TITLE=... node scripts/changeset-present.mjs [--rev <rev>] [--base <ref>]
 * Defaults: --rev HEAD, --base origin/main. Prints one line saying why.
 * Exit 0 = nothing owed or changeset present, 1 = owed and missing,
 * 2 = could not evaluate (base or rev not resolvable, git failed). A caller
 * that only mirrors the answer must not turn a 2 into a red status.
 */
import { execFileSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

import { buildPackageIndex, filterPublishedChanges } from './list-published-changes.mjs'

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..')

/**
 * The decision, free of git: `title` is the PR title, `publishedChanges` the
 * changed paths that reach the npm surface, `addedChangesets` the
 * `.changeset/*.md` files the branch adds.
 */
export function decideChangesetPresence({ title = '', publishedChanges, addedChangesets }) {
  if (title.startsWith('chore(release):')) {
    return { ok: true, reason: 'Version Packages PR: no changeset required.' }
  }
  if (publishedChanges.length === 0) {
    return { ok: true, reason: 'No change reaches the published npm surface: no changeset required.' }
  }
  const added = addedChangesets.filter((f) => f !== '.changeset/README.md')
  if (added.length === 0) {
    return {
      ok: false,
      reason:
        "Package changes present but no changeset. Run 'pnpm changeset' / 'pnpm changeset:ai', or wait for pr-review to generate one.",
    }
  }
  return { ok: true, reason: `Changeset present: ${added.join(', ')}` }
}

function gitLines(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

function flag(name, fallback) {
  const i = process.argv.indexOf(name)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

/**
 * Evaluate one commit. `git` and `published` are injectable so the exit-code
 * contract is testable without a repository. Returns `{ code, reason }`:
 * 0 and 1 are real answers, 2 means the diff itself could not be read.
 */
export function evaluateChangesetPresence({
  rev = 'HEAD',
  base = 'origin/main',
  title = '',
  git = gitLines,
  published = (paths) => filterPublishedChanges(paths, buildPackageIndex()),
} = {}) {
  const range = `${base}...${rev}`
  let pkgChanges
  let addedChangesets
  try {
    pkgChanges = git(['diff', '--name-only', range, '--', 'packages/**', 'adapters/**'])
    addedChangesets = git(['diff', '--diff-filter=A', '--name-only', range, '--', '.changeset/*.md'])
  } catch (err) {
    const detail = String(err?.stderr || err?.message || err).trim().split('\n')[0]
    return { code: 2, reason: `Could not evaluate ${range}: ${detail}` }
  }
  const { ok, reason } = decideChangesetPresence({
    title,
    publishedChanges: published(pkgChanges),
    addedChangesets,
  })
  return { code: ok ? 0 : 1, reason }
}

function main() {
  const { code, reason } = evaluateChangesetPresence({
    rev: flag('--rev', 'HEAD'),
    base: flag('--base', 'origin/main'),
    title: process.env.PR_TITLE ?? '',
  })
  console.log(reason)
  return code
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Anything unexpected is "could not evaluate" (2), never "owed and missing"
  // (1): an uncaught throw would exit 1 and read as a real answer.
  let code
  try {
    code = main()
  } catch (err) {
    console.log(`Could not evaluate: ${String(err?.message || err).split('\n')[0]}`)
    code = 2
  }
  process.exit(code)
}
