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
 * Per public workspace package that the Release workflow publishes (it has a
 * CHANGELOG.md, so the never-released unscoped `agentproto` placeholder is
 * left out while `create-agentproto-app` is in) it runs
 *   npm trust github <name> --repo agentproto/ts --file release.yml
 *     --env npm-publish --allow-publish --allow-stage-publish --yes
 * (npm >= 11.15), 2 s apart as npm advises. The `npm-publish` environment is
 * the one release.yml's publish job uses in oidc mode, so no other job,
 * branch or workflow can mint a publish token; `--allow-stage-publish` lets
 * the same configuration serve the staged fallback. A package that already
 * has this trusted publisher (`npm trust list --json`) is skipped. A name that
 * is not on npm yet is skipped: npm can only trust an existing package, so
 * create it first (staged first version) and re-run.
 *
 * A new trusted publisher expires if no publish uses it within 2 days: run
 * --apply right before a release that publishes every configured package.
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
 *   --env <environment>   default npm-publish
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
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
export async function planTrust(entries, exists, { repo = 'agentproto/ts', only = null, released = () => true } = {}) {
  const todo = []
  const skipped = []
  const warnings = []
  for (const entry of [...entries].sort((a, b) => a.pkg.name.localeCompare(b.pkg.name))) {
    const { pkg } = entry
    if (!pkg?.name || pkg.private === true || !released(entry)) continue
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
export function trustArgs(name, { repo = 'agentproto/ts', file = 'release.yml', env = 'npm-publish', otp = null } = {}) {
  return [
    'trust', 'github', name, '--repo', repo, '--file', file,
    ...(env ? ['--env', env] : []),
    '--allow-publish', '--allow-stage-publish', '--yes',
    ...(otp ? ['--otp', otp] : []),
  ]
}

/** Every string anywhere inside a parsed JSON value. */
function stringsIn(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const v of value) stringsIn(v, out)
  else if (value && typeof value === 'object') for (const v of Object.values(value)) stringsIn(v, out)
  return out
}

/**
 * Whether `npm trust list <pkg> --json` output already holds this trusted
 * publisher: one configuration naming the repository, the workflow file and
 * the environment (at any depth, the JSON shape is not documented). true /
 * false, or null when the output is not JSON (then --apply tries anyway and
 * npm reports a duplicate itself).
 */
export function hasMatchingTrust(jsonText, { repo = 'agentproto/ts', file = 'release.yml', env = 'npm-publish' } = {}) {
  let parsed
  try {
    parsed = JSON.parse(String(jsonText))
  } catch {
    return null
  }
  let entries = [parsed]
  if (Array.isArray(parsed)) entries = parsed
  else if (parsed && typeof parsed === 'object') entries = Object.values(parsed).find(Array.isArray) ?? [parsed]
  const [owner, name] = repo.toLowerCase().split('/')
  return entries.some((e) => {
    const values = stringsIn(e).map((v) => v.toLowerCase())
    const has = (needle) => values.some((v) => v === needle || v.endsWith(`/${needle}`))
    return (has(repo.toLowerCase()) || (has(owner) && has(name))) && has(file.toLowerCase()) && (!env || has(env.toLowerCase()))
  })
}

function arg(argv, flag) {
  const i = argv.indexOf(flag)
  return i === -1 ? null : argv[i + 1]
}

async function main(argv) {
  const apply = argv.includes('--apply')
  const repo = arg(argv, '--repo') ?? 'agentproto/ts'
  const file = arg(argv, '--file') ?? 'release.yml'
  const env = arg(argv, '--env') ?? 'npm-publish'
  const otp = arg(argv, '--otp')
  const onlyArg = arg(argv, '--only')
  const only = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim()).filter(Boolean)) : null

  const released = ({ dir }) => existsSync(resolve(ROOT, dir, 'CHANGELOG.md'))
  const { todo, skipped, warnings } = await planTrust(workspacePackageDirs(ROOT), (p) => nameExists(p), { repo, only, released })
  for (const w of warnings) console.log(`warn    ${w.name}: ${w.problems.join('; ')} (OIDC publish would fail with E422)`)
  for (const s of skipped) console.log(`skip    ${s.name}: ${s.why}`)
  for (const t of todo) console.log(`${apply ? 'run   ' : 'would '} npm ${trustArgs(t.name, { repo, file, env }).join(' ')}`)
  console.log(`\n${todo.length} to configure, ${skipped.length} skipped, ${warnings.length} with repository warnings.${apply ? '' : ' Dry run: add --apply to run them.'}`)
  console.log('A new trusted publisher expires if no publish uses it within 2 days: apply right before a release that publishes these packages.')
  if (!apply) return 0

  let failed = 0
  let already = 0
  for (const [i, t] of todo.entries()) {
    const list = spawnSync('npm', ['trust', 'list', t.name, '--json'], { encoding: 'utf8' })
    if (list.status === 0 && hasMatchingTrust(list.stdout, { repo, file, env }) === true) {
      already++
      console.log(`skip    ${t.name}: already trusts ${repo} ${file}${env ? ` (${env})` : ''}`)
      continue
    }
    const res = spawnSync('npm', trustArgs(t.name, { repo, file, env, otp }), { stdio: 'inherit' })
    if (res.status !== 0) {
      failed++
      console.error(`✗ ${t.name}: npm trust exited ${res.status}`)
    }
    if (i < todo.length - 1) await new Promise((r) => setTimeout(r, 2000))
  }
  console.log(`${todo.length - failed - already} configured, ${already} already trusted, ${failed} failed.`)
  return failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv.slice(2)))
}
