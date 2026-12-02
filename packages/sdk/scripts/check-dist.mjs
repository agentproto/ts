#!/usr/bin/env node
/**
 * Last step of `pnpm build`: the built SDK may only import what npm installs
 * next to it. Any @agentproto/* import left in dist/ (JS or .d.ts) means a
 * module escaped bundling; any undeclared third-party import is missing for
 * users. Uses the repo-wide scanner (scripts/check-bundle-externals.mjs), which
 * skips private packages, so the SDK checks itself while it is still private.
 */
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { classifyImports, importedPackages } from "../../../scripts/check-bundle-externals.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
// A `${...}` template placeholder in bundled source is not an import.
const imported = importedPackages(resolve(root, "dist")).filter(n => !n.includes("${"))
const { failures, warnings } = classifyImports(pkg, imported, {
  workspace: new Set(),
  privateNames: new Set(),
})
const problems = [...failures.map(f => `${f.dep}: ${f.reason}`), ...warnings.map(w => `${w}: imported but not declared`)]
if (problems.length) {
  console.error(`check-dist: @agentproto/sdk dist/ imports what npm will not install:\n  ${problems.join("\n  ")}`)
  process.exit(1)
}
console.log(`check-dist: ${imported.length} external package(s), all declared, no @agentproto/* import left.`)
