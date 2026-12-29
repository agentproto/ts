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
 * With --exclude-new-names, a package whose NAME npm has never seen is taken
 * out of the batch instead: trusted publishing cannot create a package, so
 * its exchange answers 404 and, alone in the batch, used to fail the whole
 * run (every Release from 2026-12-12 02:28 UTC on, for one new name). The
 * excluded set also takes every pending package that needs an excluded one
 * installed next to it (dependencies, optionalDependencies,
 * peerDependencies, transitively): publishing those would ship a package npm
 * cannot install. Each excluded package is dropped from the packages file so
 * the post-publish checks do not wait for it, written to --excluded-file, and
 * listed in the job summary with what a maintainer must do (first publish by hand, then
 * scripts/npm-trust-setup.mjs). `pending=true|false` goes to $GITHUB_OUTPUT:
 * false when nothing is left to publish. An unknown registry answer keeps the
 * package in the batch (fail open: its exchange then decides). Right before
 * `changeset publish`, `--mark-private <excluded-file>` marks the listed
 * packages `"private": true` in the job's checkout so the publish skips them.
 *
 * Exit 1 (before anything is published) when the setup is wrong for the whole
 * run (runner, permission, npm version, a stored token), when any pending
 * publishable package fails its repository check, or when npm refuses the OIDC
 * token for ANY package left in the publish set. A refusal on one package used
 * to be a warning so the others still published, which left a half-released
 * version (and could publish a dependent after its dependency was refused).
 * Never-published names excluded with --exclude-new-names, and their
 * dependents, are not in the publish set and therefore do not block. An answer
 * that is neither yes nor no (network, 5xx) stays a warning: the exchange
 * endpoint is not in npm's public docs, and the publish itself still fails
 * loudly.
 *
 * Usage:
 *   node scripts/check-npm-oidc.mjs [--packages-file <file>] [--skip-exchange]
 *     [--exclude-new-names --excluded-file <file>]
 *   node scripts/check-npm-oidc.mjs --mark-private <excluded-file>
 *
 * --packages-file: `name@version` per line (the output of
 * list-unpublished-packages.mjs). Without it, every public workspace package.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT, nameExists, workspacePackageDirs } from './list-unpublished-packages.mjs'
import { packageDependencyNames } from './lib/release-deps.mjs'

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

/**
 * The packages of `packages` ([{ name, dir, pkg }]) that must not be published
 * because a name in `missing` is not on npm. A missing name is excluded itself;
 * a package depending on an excluded one (transitively, within `packages`) is
 * excluded with `blockedBy` naming that dependency. Dependencies come from the
 * package.json fields npm installs and from generated template manifests (see
 * scripts/lib/release-deps.mjs), never devDependencies.
 * Returns [{ name, version, blockedBy }], `blockedBy` null for a missing name.
 */
export function excludeWithDependents(packages, missing, { root = ROOT } = {}) {
  const excluded = new Map()
  const entries = new Map(packages.map((entry) => [entry.pkg?.name ?? entry.name, entry]))
  const known = new Set([...entries.keys(), ...missing])
  for (const [name, { pkg }] of entries) {
    if (missing.has(name)) excluded.set(name, { name, version: pkg.version, blockedBy: null })
  }
  let grew = excluded.size > 0
  while (grew) {
    grew = false
    for (const [name, entry] of entries) {
      if (excluded.has(name)) continue
      const deps = packageDependencyNames({ ...entry, name }, { root, known })
      const blockedBy = [...deps].find((dep) => excluded.has(dep))
      if (blockedBy) {
        excluded.set(name, { name, version: entry.pkg.version, blockedBy })
        grew = true
      }
    }
  }
  return [...excluded.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** `name@version` lines of `text` without the ones naming a package in `names`. */
export function filterPackageList(text, names) {
  const drop = new Set(names)
  return String(text)
    .split('\n')
    .filter((raw) => {
      const line = raw.trim()
      if (!line || line.startsWith('#')) return true
      const at = line.lastIndexOf('@')
      return !drop.has(at > 0 ? line.slice(0, at) : line)
    })
    .join('\n')
}

/** Markdown for $GITHUB_STEP_SUMMARY listing what this run leaves out. */
export function formatExclusionSummary(excluded) {
  if (excluded.length === 0) return ''
  const rows = excluded.map(({ name, version, blockedBy }) =>
    `| \`${name}@${version}\` | ${blockedBy ? `depends on \`${blockedBy}\`, which is not published` : 'never published on npm'} |`,
  )
  const firsts = excluded.filter((e) => !e.blockedBy).map((e) => e.name)
  return [
    '### npm: packages left out of this release',
    '',
    'Trusted publishing (OIDC) cannot create a package on npm, so this run does not publish these. The other pending packages go on to the publish.',
    '',
    '| Package | Why |',
    '| --- | --- |',
    ...rows,
    '',
    'To release them: a maintainer publishes the first version of each never-published name by hand ' +
      '(`npm publish --access public` from its package directory, approved with the security key), then runs ' +
      firsts.map((n) => `\`node scripts/npm-trust-setup.mjs --apply --only ${n}\``).join(', ') +
      ' and re-runs Release. The packages that depend on them go out with that run.',
    '',
  ].join('\n')
}

/**
 * Marks each of `names` `"private": true` in its package.json under `root`, so
 * `changeset publish` skips it. `dirs` maps a package name to its workspace
 * dir. Runs right before the publish, after the bundle check (which reads
 * `private` as "must be bundled"). The checkout is never committed.
 */
export function markPrivate({ root = ROOT, dirs, names }) {
  for (const name of names) {
    const dir = dirs.get(name)
    if (!dir) throw new Error(`${name} is not a public workspace package`)
    const file = join(root, dir, 'package.json')
    const json = JSON.parse(readFileSync(file, 'utf8'))
    json.private = true
    writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`)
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
 * { fatal: string[], perPackage: string[], warnings: string[] }, plus
 * `excluded` (see {@link excludeWithDependents}) when `excludeNewNames`.
 */
export async function runChecks({ env, npmVersion, npmrcFiles, packages, fetchImpl = fetch, skipExchange = false, excludeNewNames = false, root = ROOT }) {
  const fatal = [...checkJobEnvironment(env), ...checkNpmVersion(npmVersion)]
  for (const source of findStoredTokens(env, npmrcFiles)) {
    fatal.push(`a stored npm token is configured (${source}): in oidc mode a missing trusted publisher would fall back to it instead of failing`)
  }
  const perPackage = []
  const repositoryProblems = new Map()
  for (const { pkg, dir } of packages) {
    const problem = checkRepository(pkg, dir)
    if (problem) repositoryProblems.set(pkg.name, problem)
  }
  const warnings = []
  const done = (extra = {}) => (excludeNewNames ? { fatal, perPackage, warnings, excluded: [], ...extra } : { fatal, perPackage, warnings })
  if (packages.length === 0 || fatal.length > 0) return done()

  let excluded = []
  if (excludeNewNames) {
    const exists = await mapLimit(packages, CONCURRENCY, async ({ pkg }) => ({ name: pkg.name, exists: await nameExists(pkg, fetchImpl) }))
    excluded = excludeWithDependents(packages, new Set(exists.filter((e) => e.exists === false).map((e) => e.name)), { root })
    const out = new Set(excluded.map((e) => e.name))
    packages = packages.filter(({ pkg }) => !out.has(pkg.name))
  }
  // A repository mismatch will make npm refuse that package at publish time;
  // block the whole run before the exchange instead of half-publishing. A
  // package already left out of this run by --exclude-new-names is not checked.
  for (const { pkg } of packages) {
    const problem = repositoryProblems.get(pkg.name)
    if (problem) fatal.push(problem)
  }
  if (fatal.length > 0 || skipExchange || packages.length === 0) return done({ excluded })

  let idToken
  try {
    idToken = await requestIdToken(env, fetchImpl)
  } catch (err) {
    fatal.push(String(err?.message ?? err))
    return done({ excluded })
  }
  const results = await mapLimit(packages, CONCURRENCY, async ({ pkg }) => ({ name: pkg.name, ...(await exchangeStatus(pkg.name, idToken, fetchImpl)) }))
  const refused = results.filter((r) => r.result === 'refused')
  for (const r of refused) {
    fatal.push(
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
  return done({ excluded })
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

function argValue(args, flag) {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : null
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
const cliArgs = process.argv.slice(2)

if (isMain && cliArgs.includes('--mark-private')) {
  const file = argValue(cliArgs, '--mark-private')
  const names = file && existsSync(file) ? parsePackageList(readFileSync(file, 'utf8')) : []
  markPrivate({ dirs: new Map(loadPackages(null).map((p) => [p.name, p.dir])), names })
  console.error(`[check-npm-oidc] ${names.length} package(s) marked private for this publish: ${names.join(', ') || 'none'}`)
} else if (isMain) {
  const args = cliArgs
  const packagesFile = argValue(args, '--packages-file')
  const excludedFile = argValue(args, '--excluded-file')
  const excludeNewNames = args.includes('--exclude-new-names')
  const names = packagesFile ? parsePackageList(readFileSync(packagesFile, 'utf8')) : null
  const packages = loadPackages(names)
  const { fatal, perPackage, warnings, excluded = [] } = await runChecks({
    env: process.env,
    npmVersion: npmVersion(),
    npmrcFiles: readNpmrcFiles(process.env),
    packages,
    skipExchange: args.includes('--skip-exchange'),
    excludeNewNames,
  })
  if (excludeNewNames && excludedFile) {
    writeFileSync(excludedFile, excluded.map(({ name, version }) => `${name}@${version}\n`).join(''))
  }
  if (excluded.length > 0 && fatal.length === 0) {
    if (packagesFile) writeFileSync(packagesFile, filterPackageList(readFileSync(packagesFile, 'utf8'), excluded.map((e) => e.name)))
    for (const { name, version, blockedBy } of excluded) {
      console.log(
        blockedBy
          ? `::warning::${name}@${version} left out of this release: it depends on ${blockedBy}, which is not on npm yet`
          : `::warning::${name}@${version} left out of this release: the name has never been published and trusted publishing cannot create it. Publish its first version by hand, then run node scripts/npm-trust-setup.mjs --apply --only ${name}`,
      )
    }
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatExclusionSummary(excluded))
  }
  if (excludeNewNames && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `pending=${packages.length - excluded.length > 0}\n`)
  }
  for (const w of warnings) console.log(`::warning::${w}`)
  for (const p of perPackage) console.log(`::error::${p}`)
  for (const f of fatal) console.log(`::error::${f}`)
  console.error(
    `[check-npm-oidc] ${packages.length} package(s) checked: ${fatal.length} blocking, ${warnings.length} warning(s), ${excluded.length} left out`,
  )
  process.exit(fatal.length > 0 ? 1 : 0)
}
