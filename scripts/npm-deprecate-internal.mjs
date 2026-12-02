#!/usr/bin/env node
/**
 * npm-deprecate-internal: deprecate, on npm, the @agentproto packages that are
 * no longer published from this repo. Run by a maintainer with 2FA, never by
 * CI. Dry run by default.
 *
 * Two cases, both read from the workspace and the registry (nothing to list by
 * hand):
 *   - internal: a workspace package that is `"private": true` but has versions
 *     on npm (it used to be published; its code now ships bundled inside
 *     @agentproto/cli, a harness or @agentproto/sdk);
 *   - renamed: an `@agentproto/adapter-<slug>` on npm whose harness is now
 *     published as `@agentproto/harness-<slug>` (a public workspace package).
 * A package whose `latest` version is already deprecated is skipped, so a
 * second run only does what is left.
 *
 * Deprecate, never unpublish: old CLIs and pinned installs in other repos
 * (Bureau <= 0.4.1, for one) keep installing the published versions; they only
 * print the message. `npm deprecate "<name>@*"` covers every published version.
 *
 * Usage:
 *   node scripts/npm-deprecate-internal.mjs                  # dry run: print the plan
 *   node scripts/npm-deprecate-internal.mjs --apply [--otp <code>]
 *   --only <name>[,<name>...]   restrict to these packages
 *   --skip <name>[,<name>...]   leave these out (e.g. the 7 Bureau still installs)
 *   --json                      print the plan as JSON
 */
import { spawnSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { workspacePackageDirs } from './check-changeset-coverage.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REGISTRY = process.env.NPM_CONFIG_REGISTRY?.replace(/\/$/, '') || 'https://registry.npmjs.org'

export const internalMessage = (name) =>
  `${name} is now internal to agentproto and no longer published. Install @agentproto/cli. ` +
  'To build tools, drivers, apps or harnesses, use @agentproto/sdk. Published versions keep working.'

export const renamedMessage = (from, to) =>
  `${from} is renamed ${to} (needs @agentproto/cli >= 1.32.0). Published versions keep working.`

/** `{ exists, latest, deprecated }` for a package name; `null` when the registry could not answer. */
export async function registryState(name, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${REGISTRY}/${name.replace('/', '%2f')}/latest`)
    if (res.status === 404) return { exists: false, latest: null, deprecated: false }
    if (res.status !== 200) return null
    const doc = await res.json()
    return { exists: true, latest: doc.version ?? null, deprecated: typeof doc.deprecated === 'string' && doc.deprecated.length > 0 }
  } catch {
    return null
  }
}

/**
 * The deprecation plan. `pkgs` is every workspace package.json; `state(name)`
 * answers {@link registryState}. Returns `{ todo, skipped }`: `todo` entries
 * are `{ name, reason, message }`, `skipped` entries say why not.
 */
export async function planDeprecations(pkgs, state, { only = null, skip = new Set() } = {}) {
  const candidates = []
  for (const pkg of pkgs) {
    if (!pkg?.name?.startsWith('@agentproto/')) continue
    if (pkg.private === true) {
      candidates.push({ name: pkg.name, reason: 'internal', message: internalMessage(pkg.name) })
      continue
    }
    const m = /^@agentproto\/harness-(.+)$/.exec(pkg.name)
    if (m) {
      const old = `@agentproto/adapter-${m[1]}`
      if (!pkgs.some((p) => p?.name === old)) {
        candidates.push({ name: old, reason: 'renamed', message: renamedMessage(old, pkg.name) })
      }
    }
  }
  const todo = []
  const skipped = []
  for (const c of candidates.sort((a, b) => a.name.localeCompare(b.name))) {
    if (only && !only.has(c.name)) continue
    if (skip.has(c.name)) {
      skipped.push({ name: c.name, why: 'skipped by --skip' })
      continue
    }
    const s = await state(c.name)
    if (s === null) skipped.push({ name: c.name, why: 'registry did not answer; re-run' })
    else if (!s.exists) skipped.push({ name: c.name, why: 'never published' })
    else if (s.deprecated) skipped.push({ name: c.name, why: `already deprecated (latest ${s.latest})` })
    else todo.push(c)
  }
  return { todo, skipped }
}

/** The npm argv for one entry (no shell, so the message needs no quoting). */
export function deprecateArgs({ name, message }, otp) {
  return ['deprecate', `${name}@*`, message, ...(otp ? ['--otp', otp] : [])]
}

function listArg(argv, flag) {
  const i = argv.indexOf(flag)
  return i === -1 ? null : new Set(argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean))
}

async function main(argv) {
  const apply = argv.includes('--apply')
  const otpIdx = argv.indexOf('--otp')
  const otp = otpIdx === -1 ? null : argv[otpIdx + 1]
  const pkgs = workspacePackageDirs(ROOT).map(({ pkg }) => pkg)
  const { todo, skipped } = await planDeprecations(pkgs, (n) => registryState(n), {
    only: listArg(argv, '--only'),
    skip: listArg(argv, '--skip') ?? new Set(),
  })

  if (argv.includes('--json')) {
    console.log(JSON.stringify({ todo, skipped }, null, 2))
    if (!apply) return 0
  } else {
    for (const s of skipped) console.log(`skip    ${s.name}: ${s.why}`)
    for (const t of todo) console.log(`${apply ? 'run   ' : 'would '} npm deprecate "${t.name}@*" "${t.message}"`)
    console.log(`\n${todo.length} to deprecate, ${skipped.length} skipped.${apply ? '' : ' Dry run: add --apply to run them.'}`)
  }
  if (!apply) return 0

  let failed = 0
  for (const t of todo) {
    const res = spawnSync('npm', deprecateArgs(t, otp), { stdio: 'inherit' })
    if (res.status !== 0) {
      failed++
      console.error(`✗ ${t.name}: npm deprecate exited ${res.status}`)
    }
  }
  console.log(`${todo.length - failed} deprecated, ${failed} failed.`)
  return failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv.slice(2)))
}
