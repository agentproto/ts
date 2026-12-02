#!/usr/bin/env node
/**
 * npm-trust-setup: configure npm trusted publishing (OIDC) for every public
 * @agentproto package, so the Release workflow publishes with no stored
 * token. Run by a maintainer with 2FA (since August 2026 a bypass-2FA token
 * cannot change trusted-publishing settings), never by CI. Dry run by default.
 *
 * Why: npm removes direct publishing from bypass-2FA granular tokens around
 * January 2027, and write tokens expire after 90 days at most (the
 * 2026-11-30 Release failures). Trusted publishing is configured per package,
 * which is practical for the ~26 packages left public, not the 180 of before.
 *
 * Per public workspace package it runs
 *   npm trust github <name> --repo agentproto/ts --file release.yml --allow-publish --yes
 * (npm >= 11.15). A name that is not on npm yet is skipped: npm can only trust
 * an existing package, so create it first (staged first version) and re-run.
 * A package whose `repository` does not point at this repo and its directory
 * is reported: npm rejects an OIDC publish whose provenance does not match
 * (E422).
 *
 * Usage:
 *   node scripts/npm-trust-setup.mjs                 # dry run: print the plan
 *   node scripts/npm-trust-setup.mjs --apply [--otp <code>]
 *   --only <name>[,<name>...]
 *   --repo <owner/name>   default agentproto/ts
 *   --file <workflow>     default release.yml
 */
import { spawnSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { workspacePackageDirs } from './check-changeset-coverage.mjs'
import { nameExists } from './list-unpublished-packages.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Problems npm's OIDC check would reject: repository URL and directory. */
export function repositoryProblems({ dir, pkg }, repo) {
  const r = pkg.repository
  const url = typeof r === 'string' ? r : r?.url
  const problems = []
  const want = new RegExp(`github\\.com[/:]${repo.replace('/', '\\/')}(\\.git)?$`)
  if (!url || !want.test(url.replace(/^git\+/, ''))) problems.push(`repository.url should be https://github.com/${repo}`)
  if (typeof r !== 'object' || r.directory !== dir) problems.push(`repository.directory should be "${dir}"`)
  return problems
}

/**
 * The trust plan over `entries` (`[{ dir, pkg }]`); `exists(name)` answers
 * true / false / null like {@link nameExists}.
 */
export async function planTrust(entries, exists, { repo = 'agentproto/ts', only = null } = {}) {
  const todo = []
  const skipped = []
  const warnings = []
  for (const entry of [...entries].sort((a, b) => a.pkg.name.localeCompare(b.pkg.name))) {
    const { pkg } = entry
    if (!pkg?.name?.startsWith('@agentproto/') || pkg.private === true) continue
    if (only && !only.has(pkg.name)) continue
    const problems = repositoryProblems(entry, repo)
    if (problems.length) warnings.push({ name: pkg.name, problems })
    const on = await exists({ name: pkg.name })
    if (on === null) skipped.push({ name: pkg.name, why: 'registry did not answer; re-run' })
    else if (!on) skipped.push({ name: pkg.name, why: 'not on npm yet: create it (staged first version), then re-run' })
    else todo.push({ name: pkg.name })
  }
  return { todo, skipped, warnings }
}

/** The npm argv for one package (no shell). */
export function trustArgs(name, { repo = 'agentproto/ts', file = 'release.yml', otp = null } = {}) {
  return ['trust', 'github', name, '--repo', repo, '--file', file, '--allow-publish', '--yes', ...(otp ? ['--otp', otp] : [])]
}

function arg(argv, flag) {
  const i = argv.indexOf(flag)
  return i === -1 ? null : argv[i + 1]
}

async function main(argv) {
  const apply = argv.includes('--apply')
  const repo = arg(argv, '--repo') ?? 'agentproto/ts'
  const file = arg(argv, '--file') ?? 'release.yml'
  const otp = arg(argv, '--otp')
  const onlyArg = arg(argv, '--only')
  const only = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim()).filter(Boolean)) : null

  const { todo, skipped, warnings } = await planTrust(workspacePackageDirs(ROOT), (p) => nameExists(p), { repo, only })
  for (const w of warnings) console.log(`warn    ${w.name}: ${w.problems.join('; ')} (OIDC publish would fail with E422)`)
  for (const s of skipped) console.log(`skip    ${s.name}: ${s.why}`)
  for (const t of todo) console.log(`${apply ? 'run   ' : 'would '} npm ${trustArgs(t.name, { repo, file }).join(' ')}`)
  console.log(`\n${todo.length} to configure, ${skipped.length} skipped, ${warnings.length} with repository warnings.${apply ? '' : ' Dry run: add --apply to run them.'}`)
  if (!apply) return 0

  let failed = 0
  for (const t of todo) {
    const res = spawnSync('npm', trustArgs(t.name, { repo, file, otp }), { stdio: 'inherit' })
    if (res.status !== 0) {
      failed++
      console.error(`✗ ${t.name}: npm trust exited ${res.status}`)
    }
  }
  console.log(`${todo.length - failed} configured, ${failed} failed.`)
  return failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv.slice(2)))
}
