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
 * Usage: PR_TITLE=... node scripts/changeset-present.mjs [--rev <rev>] [--base <ref>] [--root <dir>]
 * Defaults: --rev HEAD, --base origin/main, --root this repository. Prints one line saying why.
 * Exit 0 = nothing owed or changeset present, 1 = owed and missing,
 * 2 = could not evaluate (base or rev not resolvable, git failed). A caller
 * that only mirrors the answer must not turn a 2 into a red status.
 */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// `list-published-changes.mjs` is imported inside main(), not here: a throw
// while loading it would end the process with exit 1 before any code of this
// file runs, and exit 1 means "owed and missing".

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

const gitLinesIn = (root) => (args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)

function flag(name, fallback) {
  const i = process.argv.indexOf(name)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

/**
 * Evaluate one commit. `git` runs a git command and returns its output lines;
 * `published` filters changed paths down to the published npm surface. Both
 * are passed in, so the exit-code contract is testable without a repository.
 * Returns `{ code, reason }`:
 * 0 and 1 are real answers, 2 means the diff itself could not be read.
 */
export function evaluateChangesetPresence({
  rev = 'HEAD',
  base = 'origin/main',
  title = '',
  git,
  published,
}) {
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

async function main() {
  const root = resolve(flag('--root', ROOT))
  const { buildPackageIndex, filterPublishedChanges } = await import('./list-published-changes.mjs')
  const { code, reason } = evaluateChangesetPresence({
    rev: flag('--rev', 'HEAD'),
    base: flag('--base', 'origin/main'),
    title: process.env.PR_TITLE ?? '',
    git: gitLinesIn(root),
    published: (paths) => filterPublishedChanges(paths, buildPackageIndex(root)),
  })
  console.log(reason)
  return code
}

// Compared through realpath: Node resolves symlinks in `import.meta.url` but
// not in `process.argv[1]`, so a plain URL comparison is false when the script
// is reached through a symlinked path, and the gate would then exit 0 without
// having evaluated anything.
function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  // Anything unexpected, a failed import included, is "could not evaluate"
  // (2), never "owed and missing" (1): an uncaught throw would exit 1 and
  // read as a real answer.
  let code
  try {
    code = await main()
  } catch (err) {
    console.log(`Could not evaluate: ${String(err?.message || err).split('\n')[0]}`)
    code = 2
  }
  process.exit(code)
}
