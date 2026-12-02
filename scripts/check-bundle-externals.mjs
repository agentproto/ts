#!/usr/bin/env node
/**
 * check-bundle-externals: every `@agentproto/*` module a PUBLISHED package
 * imports at runtime or from its type declarations must be installable by
 * whoever installs that package.
 *
 * Why: most workspace packages are becoming private and bundled into their
 * public consumers (`@agentproto/cli`, the harnesses, `@agentproto/sdk`). A
 * bundle that still imports a private package, or an `@agentproto/*` package
 * it never declared, installs fine and then crashes on first import
 * (`ERR_MODULE_NOT_FOUND`), or ships `.d.ts` files whose types resolve to
 * nothing. The build gives no warning: tsup leaves any import it doesn't
 * bundle as an external. This check reads the built files the way npm users
 * get them.
 *
 * Rule, per public workspace package with a `dist/`:
 *   - scan `dist/**` `.mjs` / `.js` / `.cjs` / `.d.ts` / `.d.mts` / `.d.cts`
 *     for static `import`/`export ... from`, `import("...")` and
 *     `require("...")` specifiers;
 *   - a specifier naming a PRIVATE workspace package fails (it is not on npm,
 *     or not maintained there: it must be bundled);
 *   - an `@agentproto/*` or other workspace package the package does not
 *     declare in `dependencies`, `optionalDependencies` or `peerDependencies`
 *     fails (it is not installed next to it);
 *   - a third-party specifier the package does not declare is reported as a
 *     warning only: some are optional (`try { require("canvas") } catch`) or
 *     resolved by the host, and the packed-install smoke is the gate for them.
 * Node builtins and the package's own name are always fine.
 *
 * Known failures that a planned change fixes are listed in
 * `scripts/bundle-externals-baseline.json` (`{ "<package>": { "<dep>": "why" } }`):
 * they are reported but do not fail, and an entry that no longer fails is
 * reported as stale so the list only shrinks.
 *
 * A package that was not built (no `dist/`) is skipped: CI runs this after
 * the build of the affected packages, and the Release job after `pnpm build`.
 *
 * Usage:
 *   node scripts/check-bundle-externals.mjs [--root <dir>] [--warnings]
 *   --warnings  also print undeclared third-party specifiers
 * Exit: 0 clean, 1 at least one failing import.
 */
import { builtinModules } from 'node:module'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

import { workspacePackageDirs } from './check-changeset-coverage.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCANNED = /\.(mjs|js|cjs|d\.ts|d\.mts|d\.cts)$/
const MAX_BYTES = 64 * 1024 * 1024
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)])

/**
 * Module specifiers a JS or `.d.ts` file imports. Line-oriented regexes, not
 * a parser: a specifier only counts when it sits in an import position
 * (`from "x"`, `import "x"`, `import("x")`, `require("x")`), which skips
 * ordinary strings. A template literal in a scaffolder that spells an import
 * can still match; such a file is either listed in the package's own deps or
 * shows up as a warning, never silently.
 */
export function importSpecifiers(text) {
  const out = new Set()
  // Doc-comment and line-comment lines carry usage examples
  // (` *   import { x } from "@agentproto/pack"`), not imports.
  text = text
    .split('\n')
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .join('\n')
  const patterns = [
    /\bfrom\s*["']([^"'\n]+)["']/g,
    /^\s*import\s*["']([^"'\n]+)["']/gm,
    /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
  ]
  for (const re of patterns) for (const m of text.matchAll(re)) out.add(m[1])
  return [...out]
}

/** The package a bare specifier resolves to, or null for relative/absolute/URL/builtin ones. */
export function packageOfSpecifier(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || /^[a-z]+:/i.test(spec)) {
    return null
  }
  if (BUILTINS.has(spec) || BUILTINS.has(spec.split('/')[0])) return null
  const parts = spec.split('/')
  if (spec.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null
  return parts[0]
}

/**
 * Classify one package's imported package names.
 * @returns {{ failures: Array<{dep: string, reason: string}>, warnings: string[] }}
 */
export function classifyImports(pkg, imported, { workspace, privateNames }) {
  const declared = new Set(
    ['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((f) => Object.keys(pkg[f] ?? {})),
  )
  const failures = []
  const warnings = []
  for (const dep of [...new Set(imported)].sort()) {
    if (dep === pkg.name) continue
    if (privateNames.has(dep)) {
      failures.push({ dep, reason: 'private workspace package: bundle it (tsup noExternal) instead of importing it' })
    } else if (declared.has(dep)) {
      continue
    } else if (workspace.has(dep) || dep.startsWith('@agentproto/')) {
      failures.push({ dep, reason: 'not declared in dependencies / optionalDependencies / peerDependencies' })
    } else {
      warnings.push(dep)
    }
  }
  return { failures, warnings }
}

function* walkFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      yield* walkFiles(full)
    } else if (SCANNED.test(entry.name)) {
      yield full
    }
  }
}

/** Imported package names across a built `dist/` directory. */
export function importedPackages(distDir) {
  const found = new Set()
  for (const file of walkFiles(distDir)) {
    if (statSync(file).size > MAX_BYTES) continue
    for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
      const name = packageOfSpecifier(spec)
      if (name) found.add(name)
    }
  }
  return [...found]
}

/** `{ pkg: { dep: reason } }` from the baseline file, `{}` when absent. */
export function readBaseline(file) {
  if (!existsSync(file)) return {}
  const json = JSON.parse(readFileSync(file, 'utf8'))
  delete json.$comment
  return json
}

function main(argv) {
  const rootIdx = argv.indexOf('--root')
  const root = rootIdx !== -1 ? resolve(argv[rootIdx + 1]) : ROOT
  const baseline = readBaseline(join(ROOT, 'scripts', 'bundle-externals-baseline.json'))
  const baselineHit = new Set()
  const showWarnings = argv.includes('--warnings')
  const all = workspacePackageDirs(root).filter(({ pkg }) => pkg.name)
  const workspace = new Set(all.map(({ pkg }) => pkg.name))
  const privateNames = new Set(all.filter(({ pkg }) => pkg.private === true).map(({ pkg }) => pkg.name))

  let failed = 0
  let scanned = 0
  for (const { dir, pkg } of all) {
    if (pkg.private === true) continue
    const dist = join(root, dir, 'dist')
    if (!existsSync(dist)) continue
    scanned++
    const { failures, warnings } = classifyImports(pkg, importedPackages(dist), { workspace, privateNames })
    for (const { dep, reason } of failures) {
      const known = baseline[pkg.name]?.[dep]
      if (known) {
        baselineHit.add(`${pkg.name} ${dep}`)
        console.log(`• ${pkg.name} imports ${dep}: known, ${known}`)
        continue
      }
      console.error(`✗ ${pkg.name} (${dir}/dist) imports ${dep}: ${reason}`)
      failed++
    }
    for (const dep of Object.keys(baseline[pkg.name] ?? {})) {
      if (!baselineHit.has(`${pkg.name} ${dep}`)) console.log(`• ${pkg.name} → ${dep} is in the baseline but no longer fails: remove it.`)
    }
    if (showWarnings && warnings.length) console.log(`⚠ ${pkg.name}: undeclared third-party imports: ${warnings.join(', ')}`)
  }
  if (failed) {
    console.error(`\n${failed} failing import(s). A published package can only import what npm installs next to it.`)
    return 1
  }
  console.log(`✓ ${scanned} built public package(s): every @agentproto/* and workspace import is declared and public.`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)))
}
