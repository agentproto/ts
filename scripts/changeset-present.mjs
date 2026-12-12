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
 * Exit 0 = nothing owed or changeset present, 1 = owed and missing.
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
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

function flag(name, fallback) {
  const i = process.argv.indexOf(name)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

function main() {
  const rev = flag('--rev', 'HEAD')
  const base = flag('--base', 'origin/main')
  const range = `${base}...${rev}`
  const pkgChanges = gitLines(['diff', '--name-only', range, '--', 'packages/**', 'adapters/**'])
  const publishedChanges = filterPublishedChanges(pkgChanges, buildPackageIndex())
  const addedChangesets = gitLines(['diff', '--diff-filter=A', '--name-only', range, '--', '.changeset/*.md'])
  const { ok, reason } = decideChangesetPresence({
    title: process.env.PR_TITLE ?? '',
    publishedChanges,
    addedChangesets,
  })
  console.log(reason)
  return ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main())
}
