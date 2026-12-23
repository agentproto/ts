#!/usr/bin/env node
/**
 * The `version` command of the Version Packages PR (release.yml).
 *
 * 1. `changeset version`, as before.
 * 2. When that bumped `@agentproto/runtime`, refresh the app list embedded in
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
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..')

function defaultRun(command, args) {
  return spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' }).status ?? 1
}

function defaultRuntimeVersion() {
  return JSON.parse(readFileSync(resolve(ROOT, 'packages/runtime/package.json'), 'utf8')).version
}

/** Returns the exit code. */
export function versionPackages({
  run = defaultRun,
  runtimeVersion = defaultRuntimeVersion,
  log = console.log,
} = {}) {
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
