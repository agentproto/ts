#!/usr/bin/env node
/**
 * check-public-deps: a public workspace package may not depend on a private
 * one through anything npm installs (`dependencies`, `optionalDependencies`,
 * `peerDependencies`).
 *
 * `pnpm publish` rewrites `workspace:*` to the private package's version, so
 * the published package.json asks npm for a package that is not on the
 * registry (or a frozen, deprecated copy of it): every install fails with
 * E404, or runs stale code. A public package that needs private code bundles
 * it instead, declaring it under `devDependencies` (see
 * `scripts/lib/bundle-owners.mjs`).
 *
 * Usage: node scripts/check-public-deps.mjs   (exit 1 on any violation)
 */
import { pathToFileURL } from 'node:url'

import { workspacePackageJsons } from './check-changesets.mjs'
import { publicDependsOnPrivate } from './lib/bundle-owners.mjs'

function main() {
  const pkgs = workspacePackageJsons()
  if (pkgs.length === 0) {
    console.error('Found no workspace packages: refusing to pass vacuously.')
    return 1
  }
  const bad = publicDependsOnPrivate(pkgs)
  if (bad.length === 0) {
    console.log(`✓ ${pkgs.filter((p) => p.private !== true).length} public package(s), none depends on a private one.`)
    return 0
  }
  for (const { name, field, dep } of bad) {
    console.error(`✗ ${name} lists private ${dep} in ${field}: npm cannot install it. Bundle it and move it to devDependencies.`)
  }
  return 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main())
}
