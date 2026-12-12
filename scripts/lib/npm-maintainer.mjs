// Helpers for npm-lock-tokens.mjs, a maintainer-run npm script: run by a human
// with 2FA, never by CI, and a dry run unless given --apply (the convention of
// npm-trust-setup.mjs and npm-deprecate-internal.mjs).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseCliArgs } from './cli-args.mjs'
import { packageUrl } from './npm-registry.mjs'
import { workspacePackageDirs } from '../list-unpublished-packages.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

export function parseArgs(argv) {
  const opts = parseCliArgs(argv, {
    apply: { type: 'boolean' },
    force: { type: 'boolean' },
    offline: { type: 'boolean' },
    unlock: { type: 'boolean' },
    only: { type: 'list' },
    'packages-file': { type: 'string' },
    otp: { type: 'string' },
    limit: { type: 'int' },
    'sleep-ms': { type: 'int', default: 2000 },
    help: { type: 'boolean', alias: '-h' },
  })
  opts.packagesFile = opts['packages-file']
  opts.sleepMs = opts['sleep-ms']
  if (opts.limit != null && !(opts.limit > 0)) throw new Error('--limit must be a positive number')
  return opts
}

/**
 * Public workspace packages that the Release workflow publishes: not private,
 * and with a CHANGELOG.md (the rule reconcile-release-tags.mjs uses; without
 * one, changesets has never released the package, e.g. the unscoped
 * `agentproto` placeholder, so a trusted publisher for it would expire unused).
 */
export function releasedPublicPackages(root = ROOT) {
  const names = []
  for (const dir of workspacePackageDirs(root)) {
    const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'))
    if (pkg.private || !pkg.name || !pkg.version) continue
    if (!existsSync(join(root, dir, 'CHANGELOG.md'))) continue
    names.push(pkg.name)
  }
  return names
}

/** Names from `name` or `name@version` lines. */
export function parseNameList(text) {
  const names = []
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const at = line.lastIndexOf('@')
    names.push(at > 0 ? line.slice(0, at) : line)
  }
  return [...new Set(names)]
}

/**
 * The public workspace packages to act on, in a stable order. `only` and the
 * packages file narrow the list; a name that is not a public workspace
 * package is an error (never act on a package this repo does not publish).
 */
export function selectPackages(publicNames, { only = null, fileNames = null, limit = null } = {}) {
  const known = new Set(publicNames)
  let wanted = [...publicNames].sort()
  for (const filter of [only, fileNames]) {
    if (!filter) continue
    const unknown = filter.filter((n) => !known.has(n))
    if (unknown.length) throw new Error(`not a public package of this repo: ${unknown.join(', ')}`)
    const keep = new Set(filter)
    wanted = wanted.filter((n) => keep.has(n))
  }
  return limit ? wanted.slice(0, limit) : wanted
}

export function readNamesFile(file) {
  return file ? parseNameList(readFileSync(file, 'utf8')) : null
}


/** { status, packument } from the public registry (read-only, no auth). Never throws. */
export async function fetchPackument(name, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(packageUrl(name), { headers: { Accept: 'application/json' } })
    if (res.status !== 200) return { status: res.status, packument: null }
    return { status: 200, packument: await res.json() }
  } catch (err) {
    return { status: String(err?.message ?? err), packument: null }
  }
}

/** True when the `latest` version was published through trusted publishing (OIDC). */
export function latestUsesTrustedPublishing(packument) {
  const latest = packument?.['dist-tags']?.latest
  const npmUser = latest ? packument?.versions?.[latest]?._npmUser : null
  return Boolean(npmUser?.trustedPublisher)
}

/** Shell-quotes an argument for the printed (copy-pasteable) command line. */
export function shellQuote(arg) {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${String(arg).replace(/'/g, `'\\''`)}'`
}

export function printCommand(args) {
  return ['npm', ...args].map(shellQuote).join(' ')
}

/**
 * Runs `npm <args>` with the terminal attached, so npm can show its 2FA
 * prompt or web-login link. Returns true on exit code 0.
 */
export function runNpmInteractive(args, spawn = spawnSync) {
  const res = spawn('npm', args, { stdio: 'inherit' })
  return res.status === 0
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
