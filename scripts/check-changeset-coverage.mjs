#!/usr/bin/env node
/**
 * Per-package changeset COVERAGE: every publishable package whose source
 * changed in this PR must appear in some changeset. Complements
 * `check-changesets.mjs` (which validates that changeset names are REAL) and
 * the `changeset-check` job's presence gate (which requires *a* changeset).
 *
 * The gap this closes is exactly how `@agentproto/auth` got stranded: #470
 * changed BOTH `auth` (new `eligibleProfiles` export) and `cli` (consumes it),
 * but the auto-generated changeset only listed `cli`. `changeset-check` was
 * satisfied ("a changeset exists"), `check-changesets` was satisfied ("cli is a
 * real package") — nothing verified that `auth`, also changed, was bumped. So
 * `auth` was never republished, and every `npm i -g @agentproto/cli@latest`
 * crashed on the missing export.
 *
 * Rule: a package under `packages/**` or `adapters/**` that is publishable
 * (`@agentproto/*`, not `private`) and whose publish-affecting files changed
 * vs the base ref must be named in at least one `.changeset/*.md`. A path is
 * publish-affecting when it is (see `isPublishAffecting`):
 *   - the package's `package.json`;
 *   - under `src/` and not a test (`__tests__/`, `__snapshots__/`,
 *     `*.test.*`, `*.spec.*`) — packages publish `dist`, built from `src`,
 *     and tests are never part of that build;
 *   - a README / LICENSE / CHANGELOG at the package ROOT (`isImplicitRootFile`):
 *     npm always ships it and the npm page only updates on a publish;
 *   - under one of the package's `files` entries other than `dist` (built
 *     from `src`, covered above), e.g. catalog-sync's `snapshots/`, an
 *     adapter's `HERMES.md`, a skill pack's `skills/`.
 * Docs outside `files[]` (`packages/x/docs/*.md`), test-only and config-only
 * changes do NOT require a bump.
 *
 * A PRIVATE package is never published itself, but its code ships inside the
 * public packages that bundle it (`scripts/lib/bundle-owners.mjs`). When its
 * `package.json` or non-test `src/` changes, each of those bundle owners must
 * be in a changeset instead (`changedReleaseTargets`). A private package no
 * public package bundles needs nothing. This is the ONE rule: the presence gate
 * (`list-published-changes.mjs`) and the reviewer both go through
 * `isImplicitRootFile` / `isPublishAffecting`, never their own copy.
 *
 * Deliberately lenient on timing: with ZERO changesets present it exits 0 and
 * defers to the presence gate (the reviewer writes changesets after the first
 * push). It only enforces coverage once at least one changeset exists.
 *
 * Usage: node scripts/check-changeset-coverage.mjs [baseRef]   (default origin/main)
 * Exit:  0 = every changed publishable package is covered (or nothing to check)
 *        1 = a changed publishable package is missing from every changeset
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'

import { declaredPackages } from './check-changesets.mjs'
import { computeBundleOwners } from './lib/bundle-owners.mjs'

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..')

const SKIP_DIRS = new Set(['node_modules', 'dist'])

/**
 * `[{ dir, pkg }]` for every workspace package under `packages/` and
 * `adapters/`, at any depth: `dir` is relative to `root` (no trailing slash),
 * `pkg` is the parsed package.json. Grouping dirs without a package.json
 * (`packages/driver/`, `packages/governance/`) are walked through, so their
 * nested packages (`packages/driver/agent-cli`) are found. Descent STOPS at a
 * dir that has its own package.json: anything below it (a scaffold template,
 * a test fixture) is that package's content, not a separate package.
 * node_modules, dist and dot-dirs are skipped.
 */
export function workspacePackageDirs(root = ROOT) {
  const out = []
  const walk = (rel) => {
    const abs = resolve(root, rel)
    const pj = resolve(abs, 'package.json')
    if (existsSync(pj)) {
      try {
        out.push({ dir: rel, pkg: JSON.parse(readFileSync(pj, 'utf8')) })
      } catch {
        /* unparseable package.json is not this script's problem */
      }
      return
    }
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
      walk(`${rel}/${entry.name}`)
    }
  }
  for (const group of ['packages', 'adapters']) {
    if (!existsSync(resolve(root, group))) continue
    for (const entry of readdirSync(resolve(root, group), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
      walk(`${group}/${entry.name}`)
    }
  }
  return out
}

/** Map each publishable package dir-prefix → its npm name. */
export function publishablePackageMap(root = ROOT) {
  const map = new Map() // "packages/foo/" → "@agentproto/foo"
  for (const { dir, pkg } of workspacePackageDirs(root)) {
    if (pkg.name && pkg.name.startsWith('@agentproto/') && pkg.private !== true) map.set(`${dir}/`, pkg.name)
  }
  return map
}

const TEST_PATH = /(^|\/)(__tests__|__snapshots__)\/|\.(test|spec)\.[^/]+$/

/**
 * A test file or test fixture (`__tests__/`, `__snapshots__/`, `*.test.*`,
 * `*.spec.*`). Under `src/` these are never compiled into `dist`, so they
 * don't reach the published package. Shared with `list-published-changes.mjs`
 * (the presence gate) so both gates agree on what a test is.
 */
export function isTestPath(path) {
  return TEST_PATH.test(path)
}

const IMPLICIT_ROOT_RE = /^(readme|license|licence|changelog)(\..+)?$/i

/**
 * A file npm ALWAYS puts in the tarball regardless of `files[]`: README,
 * LICENSE/LICENCE or CHANGELOG at the package root. `relPath` is relative to
 * the package dir. Single source of truth shared by both changeset gates.
 */
export function isImplicitRootFile(relPath) {
  return !relPath.includes('/') && IMPLICIT_ROOT_RE.test(relPath)
}
const UNSHIPPED_FILES_ENTRY = /^(dist|readme|license)(\..*)?$/i

/**
 * The package's `files` entries that ship content not built from `src/`,
 * normalized to path prefixes. `dist` (the build output of `src/`) and
 * README/LICENSE are dropped; negations are skipped; a glob is cut back to
 * its static leading directory (`skills/<glob>` → `skills`).
 */
export function publishedFileEntries(files) {
  const out = []
  for (const raw of Array.isArray(files) ? files : []) {
    if (typeof raw !== 'string' || raw.startsWith('!')) continue
    const segments = []
    for (const seg of raw.replace(/^\.\//, '').split('/')) {
      if (/[*?[\]{}]/.test(seg)) break
      if (seg) segments.push(seg)
    }
    const entry = segments.join('/')
    if (!entry || UNSHIPPED_FILES_ENTRY.test(segments[0])) continue
    out.push(entry)
  }
  return out
}

/** `files` entries of the package at `prefix`, read from its package.json. */
function filesFromDisk(root) {
  return (prefix) => {
    try {
      return JSON.parse(readFileSync(resolve(root, prefix, 'package.json'), 'utf8')).files
    } catch {
      return undefined
    }
  }
}

/**
 * Is `rest` (a path relative to the package dir) part of what the package
 * publishes? `files` is the package.json `files` array.
 */
export function isPublishAffecting(rest, files) {
  if (rest === 'package.json') return true
  if (isImplicitRootFile(rest)) return true
  if (rest.startsWith('src/')) return !isTestPath(rest)
  return publishedFileEntries(files).some((entry) => rest === entry || rest.startsWith(`${entry}/`))
}

/**
 * Publishable packages whose publish-affecting files changed vs base.
 * `filesOf(prefix)` returns a package's `files` array; it defaults to reading
 * `<root>/<prefix>package.json`, so every caller (coverage check, push gate,
 * auto-changeset, catalog-sync writer) applies the same rule.
 */
export function changedPublishablePackages(changedFiles, pkgMap, { root = ROOT, filesOf = filesFromDisk(root) } = {}) {
  const touched = new Set()
  const filesCache = new Map()
  for (const file of changedFiles) {
    for (const [prefix, name] of pkgMap) {
      if (!file.startsWith(prefix)) continue
      if (!filesCache.has(prefix)) filesCache.set(prefix, filesOf(prefix))
      if (isPublishAffecting(file.slice(prefix.length), filesCache.get(prefix))) touched.add(name)
    }
  }
  return touched
}

/**
 * `Map<privateName, string[]>`: the public packages that bundle each private
 * workspace package (see `scripts/lib/bundle-owners.mjs` for the graph rule).
 */
export function bundleOwnerMap(root = ROOT) {
  return computeBundleOwners(workspacePackageDirs(root).map(({ pkg }) => pkg))
}

/**
 * Map each private package dir-prefix that some public package bundles → its
 * npm name. A private package nothing bundles is absent: its changes ship
 * nowhere, so they need no changeset.
 */
export function bundledPrivatePackageMap(root = ROOT, owners = bundleOwnerMap(root)) {
  const map = new Map()
  for (const { dir, pkg } of workspacePackageDirs(root)) {
    if (pkg.name && pkg.private === true && owners.has(pkg.name)) map.set(`${dir}/`, pkg.name)
  }
  return map
}

/**
 * Does `rest` (a path relative to a private, bundled package) change what its
 * owners bundle? Its `package.json` (dependencies feed the bundle) and its
 * non-test `src/`. A private package's README / CHANGELOG / `files[]` ship
 * nowhere, so they don't count.
 */
export function isBundleAffecting(rest) {
  return rest === 'package.json' || (rest.startsWith('src/') && !isTestPath(rest))
}

/** Private, bundled packages whose bundle-affecting files changed. */
export function changedBundledPackages(changedFiles, privateMap) {
  const touched = new Set()
  for (const file of changedFiles) {
    for (const [prefix, name] of privateMap) {
      if (file.startsWith(prefix) && isBundleAffecting(file.slice(prefix.length))) touched.add(name)
    }
  }
  return touched
}

/**
 * Every public package a change set must bump: the publishable packages whose
 * publish-affecting files changed (`changedPublishablePackages`), plus the
 * bundle owners of every changed private package. This is what every
 * changeset gate checks, so a fix in a private package bundled into
 * `@agentproto/cli` is never left unreleased.
 */
export function changedReleaseTargets(
  changedFiles,
  {
    root = ROOT,
    pkgMap = publishablePackageMap(root),
    owners = bundleOwnerMap(root),
    privateMap = bundledPrivatePackageMap(root, owners),
    filesOf,
  } = {},
) {
  const targets = changedPublishablePackages(changedFiles, pkgMap, filesOf ? { root, filesOf } : { root })
  for (const name of changedBundledPackages(changedFiles, privateMap)) {
    for (const owner of owners.get(name) ?? []) targets.add(owner)
  }
  return targets
}

/** Every package named across all changesets on disk. */
function allDeclaredPackages(root = ROOT) {
  const dir = resolve(root, '.changeset')
  if (!existsSync(dir)) return { names: new Set(), fileCount: 0 }
  const files = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md')
  const names = new Set()
  for (const f of files) {
    for (const n of declaredPackages(readFileSync(resolve(dir, f), 'utf8'))) names.add(n)
  }
  return { names, fileCount: files.length }
}

function main(argv) {
  const baseRef = argv[0] || 'origin/main'
  let changedFiles = []
  try {
    changedFiles = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean)
  } catch (err) {
    console.error(`check-changeset-coverage: git diff against ${baseRef} failed: ${err.message}`)
    return 1
  }

  const owners = bundleOwnerMap()
  const privateMap = bundledPrivatePackageMap(ROOT, owners)
  const touched = changedReleaseTargets(changedFiles, { owners, privateMap })
  const viaPrivate = [...changedBundledPackages(changedFiles, privateMap)].map(
    (name) => `${name} (bundled into ${owners.get(name).join(', ')})`,
  )
  if (viaPrivate.length) console.log(`Private packages changed: ${viaPrivate.join('; ')}`)
  if (touched.size === 0) {
    console.log('No publish-affecting package file changed — coverage not required.')
    return 0
  }

  const { names: declared, fileCount } = allDeclaredPackages()
  if (fileCount === 0) {
    console.log(
      `Publishable packages changed (${[...touched].join(', ')}) but no changeset exists yet — ` +
        'deferring to the presence gate (pr-review writes one after the first push).',
    )
    return 0
  }

  const uncovered = [...touched].filter((n) => !declared.has(n))
  if (uncovered.length === 0) {
    console.log(`✓ All changed publishable packages are in a changeset: ${[...touched].join(', ')}`)
    return 0
  }

  console.error(
    `✗ Changed publishable package(s) missing from every changeset: ${uncovered.join(', ')}\n` +
      `  Changed: ${[...touched].join(', ')}\n` +
      `  Declared in changesets: ${[...declared].join(', ') || '(none)'}\n` +
      '  This is the publish-skew that stranded @agentproto/auth: a changed package that\n' +
      "  isn't bumped is never republished, so dependents ship against a stale npm version.\n" +
      "  Add each package above to a changeset (or run 'pnpm changeset').",
  )
  return 1
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(process.argv.slice(2)))
}
