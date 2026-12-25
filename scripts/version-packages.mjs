#!/usr/bin/env node
/**
 * The `version` command of the Version Packages PR (release.yml).
 *
 * 1. Add the changeset that releases the public packages carrying a package
 *    this release bumps (`scripts/lib/bundled-release.mjs`: the SDK bundles
 *    every `@agentproto/*` package but changesets does not follow
 *    `devDependencies`). The file is merged, never
 *    overwritten, and a run with nothing missing leaves it as is.
 * 2. `changeset version`, as before.
 * 3. When that bumped `@agentproto/runtime`, refresh the app list embedded in
 *    it (`packages/runtime/src/first-party-catalog.ts`) from the published
 *    catalog, so the release ships a recent one.
 *
 * The list is only a fallback: the daemon reads the live catalog, then its
 * copy on disk, and uses this one when it has neither. One refresh per release
 * is enough. It used to be part of catalog-sync.yml, which ran the whole CI
 * for each app version published.
 *
 * It is refreshed only with a runtime bump: without one the new list would
 * reach main but no npm version. A failed refresh never blocks a release: the
 * sync script leaves the file untouched and the previous list ships.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { planBundledReleases, renderChangeset } from './lib/bundled-release.mjs'
import { workspacePackageDirs } from './lib/workspace.mjs'

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..')

function defaultRun(command, args) {
  return spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' }).status ?? 1
}

function defaultRuntimeVersion() {
  return JSON.parse(readFileSync(resolve(ROOT, 'packages/runtime/package.json'), 'utf8')).version
}

const GENERATED = 'bundled-release-propagation.md'

/**
 * Adds what the pending changesets (the generated file included) still miss to
 * the propagation changeset, never dropping what it already holds; returns the
 * added packages.
 */
function defaultPropagate(root = ROOT) {
  const dir = resolve(root, '.changeset')
  const target = resolve(dir, GENERATED)
  const changesets = readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .map((f) => readFileSync(resolve(dir, f), 'utf8'))
  const workspace = workspacePackageDirs(root)
  const tsupSources = new Map()
  for (const { dir: rel, pkg } of workspace) {
    const file = resolve(root, rel, 'tsup.config.ts')
    if (pkg.name && existsSync(file)) tsupSources.set(pkg.name, readFileSync(file, 'utf8'))
  }
  const added = planBundledReleases({ pkgs: workspace.map((w) => w.pkg), tsupSources, changesets })
  const md = renderChangeset(added, existsSync(target) ? readFileSync(target, 'utf8') : null)
  if (md) writeFileSync(target, md)
  return added
}

/** Returns the exit code. */
export function versionPackages({
  run = defaultRun,
  runtimeVersion = defaultRuntimeVersion,
  log = console.log,
  root = ROOT,
  propagate = () => defaultPropagate(root),
} = {}) {
  for (const a of propagate()) log(`Bundled release: ${a.name} ${a.bump} (${a.because}).`)
  const before = runtimeVersion()
  const code = run('pnpm', ['changeset', 'version'])
  if (code !== 0) return code

  if (runtimeVersion() === before) {
    log('@agentproto/runtime is not in this release: embedded app list left as is.')
    return 0
  }
  if (run('pnpm', ['--filter', '@agentproto/runtime', 'catalog:first-party']) !== 0) {
    log('::warning::could not refresh the embedded app list: this release ships the previous one')
  }
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(versionPackages())
}
