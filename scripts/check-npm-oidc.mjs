#!/usr/bin/env node
/**
 * Preflight for npm trusted publishing (OIDC), run by the Release workflow's
 * publish job when NPM_PUBLISH_MODE=oidc, before `changeset publish`.
 *
 * `npm whoami` cannot check an OIDC setup: there is no stored token, npm
 * exchanges a GitHub OIDC token for a per-package publish token at publish
 * time. A wrong setup then shows up as one E404/ENEEDAUTH per package, or,
 * worse, as a silent fallback to a stored token. This script names the cause
 * first:
 *
 *   - the runner is GitHub-hosted (npm refuses OIDC and provenance from
 *     self-hosted runners);
 *   - the job has `id-token: write` (ACTIONS_ID_TOKEN_REQUEST_* are set);
 *   - npm is recent enough (11.15.0: trusted publishing needs 11.5.1, staged
 *     publishing 11.15.0);
 *   - no stored npm token is configured, so a missing trusted publisher
 *     fails instead of quietly publishing with a token;
 *   - every package about to be published declares this repository in
 *     `repository.url` (npm compares it with the OIDC claims);
 *   - npm accepts the OIDC token for every package about to be published:
 *     the same exchange call npm makes at publish time
 *     (POST /-/npm/v1/oidc/token/exchange/package/<name>, see npm/cli
 *     lib/utils/oidc.js), which mints a short-lived token and publishes
 *     nothing.
 *
 * Exit 1 (before anything is published) when the setup is wrong for the whole
 * run: runner, permission, npm version, a stored token, or npm refusing every
 * package. When npm refuses only some packages, each gets an ::error::
 * annotation and the script exits 0, so the others still publish; the
 * post-publish check (check-npm-published.mjs) then turns the job red. An
 * answer that is neither yes nor no (network, 5xx) is a warning: the exchange
 * endpoint is not in npm's public docs, and the publish itself still fails
 * loudly.
 *
 * Usage:
 *   node scripts/check-npm-oidc.mjs [--packages-file <file>] [--skip-exchange]
 *
 * --packages-file: `name@version` per line (the output of
 * list-unpublished-packages.mjs). Without it, every public workspace package.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT, workspacePackageDirs } from './list-unpublished-packages.mjs'

export const MIN_NPM_VERSION = '11.15.0'
export const EXPECTED_REPOSITORY = 'github.com/agentproto/ts'
const REGISTRY = 'https://registry.npmjs.org'
const CONCURRENCY = 8

/** -1 / 0 / 1 for plain x.y.z versions (prerelease suffixes ignored). */
export function compareVersions(a, b) {
  const pa = String(a).split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0)
  const pb = String(b).split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1
  }
  return 0
}

/** Problems with the job itself: runner kind and id-token permission. */
export function checkJobEnvironment(env) {
  const problems = []
  if (env.GITHUB_ACTIONS !== 'true') {
    problems.push('not running in GitHub Actions: npm trusted publishing here is set up for agentproto/ts release.yml')
  } else if (env.RUNNER_ENVIRONMENT !== 'github-hosted') {
    problems.push(
      `runner is "${env.RUNNER_ENVIRONMENT || 'unknown'}", not "github-hosted": npm accepts OIDC and builds provenance only from GitHub-hosted runners`,
    )
  }
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    problems.push('no GitHub OIDC token available: the publish job needs `permissions: id-token: write`')
  }
  return problems
}

export function checkNpmVersion(version) {
  if (!version) return [`could not read the npm version (need >= ${MIN_NPM_VERSION})`]
  return compareVersions(version, MIN_NPM_VERSION) < 0
    ? [`npm ${version} is too old for trusted publishing (need >= ${MIN_NPM_VERSION})`]
    : []
}

/** Where a stored npm token would come from: env vars and .npmrc lines. */
export function findStoredTokens(env, npmrcFiles) {
  const found = []
  for (const key of ['NODE_AUTH_TOKEN', 'NPM_TOKEN', 'NPM_CONFIG__AUTHTOKEN', 'npm_config__authToken']) {
    if (env[key]) found.push(`environment variable ${key}`)
  }
  for (const [file, text] of npmrcFiles) {
    for (const line of String(text).split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('#') || trimmed.startsWith(';')) continue
      const m = /^(\S*:)?_authToken\s*=\s*(.*)$/.exec(trimmed)
      if (!m) continue
      // `${NODE_AUTH_TOKEN}` with the variable unset resolves to nothing.
      const ref = /^\$\{(\w+)\}$/.exec(m[2].trim())
      if (ref && !env[ref[1]]) continue
      if (m[2].trim() === '') continue
      found.push(`${file}: ${trimmed.split('=')[0].trim()}`)
    }
  }
  return found
}

/** `git+https://github.com/agentproto/ts.git` -> `github.com/agentproto/ts`. */
export function normalizeRepositoryUrl(url) {
  return String(url ?? '')
    .trim()
    .replace(/^git\+/, '')
    .replace(/^(https?|ssh|git):\/\//, '')
    .replace(/^git@github\.com:/, 'github.com/')
    .replace(/^[^@/]+@/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/** null when `pkg` (a parsed package.json in workspace dir `dir`) is fine. */
export function checkRepository(pkg, dir, expected = EXPECTED_REPOSITORY) {
  const repo = pkg.repository
  const url = typeof repo === 'string' ? repo : repo?.url
  if (!url) return `${pkg.name}: package.json has no repository.url (npm rejects a trusted publish without it)`
  if (normalizeRepositoryUrl(url) !== expected) {
    return `${pkg.name}: repository.url is "${url}", expected https://${expected} (npm compares it with the OIDC claims)`
  }
  if (typeof repo === 'object' && repo.directory && repo.directory.replace(/\/+$/, '') !== dir) {
    return `${pkg.name}: repository.directory is "${repo.directory}", the package lives in "${dir}"`
  }
  return null
}

/** Package names from `name@version` lines (scoped names keep their @). */
export function parsePackageList(text) {
  const names = []
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const at = line.lastIndexOf('@')
    names.push(at > 0 ? line.slice(0, at) : line)
  }
  return [...new Set(names)]
}

export function escapePackageName(name) {
  return name.startsWith('@') ? name.replace('/', '%2f') : name
}

export async function requestIdToken(env, fetchImpl = fetch, registry = REGISTRY) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL)
  url.searchParams.append('audience', `npm:${new URL(registry).hostname}`)
  const res = await fetchImpl(url.href, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  })
  if (!res.ok) throw new Error(`GitHub refused the OIDC token request (HTTP ${res.status})`)
  const json = await res.json()
  if (!json?.value) throw new Error('GitHub answered the OIDC token request without a token')
  return json.value
}

/** 'ok' | 'refused' | 'unknown' for one package. Never throws. */
export async function exchangeStatus(name, idToken, fetchImpl = fetch, registry = REGISTRY) {
  try {
    const res = await fetchImpl(new URL(`/-/npm/v1/oidc/token/exchange/package/${escapePackageName(name)}`, registry).href, {
      method: 'POST',
      headers: { Accept: 'application/json', Authorization: `Bearer ${idToken}` },
    })
    if (res.status >= 200 && res.status < 300) return { result: 'ok', status: res.status }
    if ([400, 401, 403, 404, 422].includes(res.status)) return { result: 'refused', status: res.status }
    return { result: 'unknown', status: res.status }
  } catch (err) {
    return { result: 'unknown', status: String(err?.message ?? err) }
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i])
      }
    }),
  )
  return out
}

/**
 * Runs every check. `packages` is [{ name, dir, pkg }]. Returns
 * { fatal: string[], perPackage: string[], warnings: string[] }.
 */
export async function runChecks({ env, npmVersion, npmrcFiles, packages, fetchImpl = fetch, skipExchange = false }) {
  const fatal = [...checkJobEnvironment(env), ...checkNpmVersion(npmVersion)]
  for (const source of findStoredTokens(env, npmrcFiles)) {
    fatal.push(`a stored npm token is configured (${source}): in oidc mode a missing trusted publisher would fall back to it instead of failing`)
  }
  const perPackage = []
  for (const { pkg, dir } of packages) {
    const problem = checkRepository(pkg, dir)
    if (problem) perPackage.push(problem)
  }
  const warnings = []
  if (skipExchange || packages.length === 0 || fatal.length > 0) return { fatal, perPackage, warnings }

  let idToken
  try {
    idToken = await requestIdToken(env, fetchImpl)
  } catch (err) {
    fatal.push(String(err?.message ?? err))
    return { fatal, perPackage, warnings }
  }
  const results = await mapLimit(packages, CONCURRENCY, async ({ pkg }) => ({ name: pkg.name, ...(await exchangeStatus(pkg.name, idToken, fetchImpl)) }))
  const refused = results.filter((r) => r.result === 'refused')
  for (const r of refused) {
    perPackage.push(
      `${r.name}: npm refused the OIDC token (HTTP ${r.status}). No trusted publisher matches this repository, release.yml and the npm-publish environment, ` +
        'or a new one expired before its first publish (2 days), or the name has never been published (trusted publishing cannot create a package).',
    )
  }
  for (const r of results.filter((x) => x.result === 'unknown')) {
    warnings.push(`${r.name}: OIDC exchange gave no clear answer (${r.status}); the publish will tell`)
  }
  if (refused.length > 0 && refused.length === results.length) {
    fatal.push(`npm refused the OIDC token for all ${results.length} package(s) to publish: trusted publishing is not set up for this workflow (scripts/npm-trust-setup.mjs)`)
  }
  return { fatal, perPackage, warnings }
}

function loadPackages(names) {
  const all = []
  for (const dir of workspacePackageDirs(ROOT)) {
    const pkg = JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8'))
    if (pkg.private || !pkg.name || !pkg.version) continue
    all.push({ name: pkg.name, dir, pkg })
  }
  if (!names) return all
  const wanted = new Set(names)
  return all.filter((p) => wanted.has(p.name))
}

function readNpmrcFiles(env) {
  const files = [join(ROOT, '.npmrc'), env.NPM_CONFIG_USERCONFIG || join(homedir(), '.npmrc')]
  return files.filter((f) => existsSync(f)).map((f) => [f, readFileSync(f, 'utf8')])
}

function npmVersion() {
  try {
    return execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const fileIdx = args.indexOf('--packages-file')
  const names = fileIdx >= 0 ? parsePackageList(readFileSync(args[fileIdx + 1], 'utf8')) : null
  const packages = loadPackages(names)
  const { fatal, perPackage, warnings } = await runChecks({
    env: process.env,
    npmVersion: npmVersion(),
    npmrcFiles: readNpmrcFiles(process.env),
    packages,
    skipExchange: args.includes('--skip-exchange'),
  })
  for (const w of warnings) console.log(`::warning::${w}`)
  for (const p of perPackage) console.log(`::error::${p}`)
  for (const f of fatal) console.log(`::error::${f}`)
  console.error(
    `[check-npm-oidc] ${packages.length} package(s) checked: ${fatal.length} blocking, ${perPackage.length} per-package, ${warnings.length} warning(s)`,
  )
  process.exit(fatal.length > 0 ? 1 : 0)
}
