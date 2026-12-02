#!/usr/bin/env node
/**
 * Sets "Require two-factor authentication and disallow tokens" on every public
 * package of this repo, once it publishes through npm trusted publishing.
 * After that no npm token (bypass 2FA or not) can publish them; trusted
 * publishing keeps working (npm docs, trusted publishers). The CLI form is
 * `npm access set mfa=publish <pkg>` (libnpmaccess: publish_requires_tfa=true,
 * automation_token_overrides_tfa=false).
 *
 * Run by a maintainer with 2FA, never in CI.
 *
 *   node scripts/npm-lock-tokens.mjs              # dry run: reads the public registry, prints the commands
 *   node scripts/npm-lock-tokens.mjs --offline    # dry run without any registry read
 *   node scripts/npm-lock-tokens.mjs --apply --limit 1   # lock one package, check it on npmjs.com first
 *   node scripts/npm-lock-tokens.mjs --apply        # lock the rest
 *   node scripts/npm-lock-tokens.mjs --apply --unlock --only <pkg>   # roll back: tokens with bypass 2FA allowed again (mfa=automation)
 *
 * Safety gate: a package is locked only when its `latest` version was
 * published through trusted publishing (`_npmUser.trustedPublisher` on the
 * registry). Locking a package that still depends on NPM_TOKEN would make its
 * next release fail. --force skips the gate.
 *
 * Each `npm access set` may ask for 2FA (pass --otp <code> to forward one).
 * Exit 1 when any change failed.
 */
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

import {
  releasedPublicPackages,
  fetchPackument,
  latestUsesTrustedPublishing,
  parseArgs,
  printCommand,
  readNamesFile,
  runNpmInteractive,
  selectPackages,
  sleep,
} from './lib/npm-maintainer.mjs'

export function buildLockArgs(name, { otp = null, unlock = false } = {}) {
  const args = ['access', 'set', unlock ? 'mfa=automation' : 'mfa=publish', name]
  if (otp) args.push(`--otp=${otp}`)
  return args
}

/**
 * Splits `names` into the ones safe to lock (latest version published through
 * trusted publishing) and the ones that are not, with the reason.
 */
export async function classify(names, { fetchImpl = fetch } = {}) {
  const lockable = []
  const blocked = []
  for (const name of names) {
    const { status, packument } = await fetchPackument(name, fetchImpl)
    if (status !== 200) blocked.push({ name, reason: status === 404 ? 'not on npm' : `registry answered ${status}` })
    else if (!latestUsesTrustedPublishing(packument)) blocked.push({ name, reason: 'latest version not published through trusted publishing yet' })
    else lockable.push(name)
  }
  return { lockable, blocked }
}

export async function applyLocks(names, { apply, otp, unlock, sleepMs, spawn = spawnSync, log = console.log, wait = sleep }) {
  const done = []
  const failed = []
  for (const [i, name] of names.entries()) {
    const args = buildLockArgs(name, { otp, unlock })
    if (!apply) {
      log(printCommand(args).replace(/--otp=\S+/, '--otp=<code>'))
      continue
    }
    log(`> [${i + 1}/${names.length}] ${printCommand(buildLockArgs(name, { unlock }))}`)
    if (runNpmInteractive(args, spawn)) done.push(name)
    else failed.push(name)
    if (i < names.length - 1) await wait(sleepMs)
  }
  return { done, failed }
}

const HELP = `Usage: node scripts/npm-lock-tokens.mjs [--apply] [--unlock] [--only a,b] [--packages-file f] [--limit n] [--otp code] [--force] [--offline]
Dry run unless --apply. Run by a maintainer with 2FA, never in CI.`

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(HELP)
    process.exit(0)
  }
  if (opts.apply && opts.offline) {
    console.error('--offline is for dry runs: --apply needs the registry to check each package first')
    process.exit(1)
  }
  const names = selectPackages(
    releasedPublicPackages(),
    { only: opts.only, fileNames: readNamesFile(opts.packagesFile), limit: null },
  )
  let targets = names
  if (!opts.offline && !opts.force && !opts.unlock) {
    const { lockable, blocked } = await classify(names)
    for (const { name, reason } of blocked) console.log(`# skip ${name}: ${reason}`)
    targets = lockable
  }
  if (opts.limit) targets = targets.slice(0, opts.limit)
  if (!opts.apply) {
    console.log(`# Dry run: ${targets.length} package(s) would be ${opts.unlock ? 'unlocked (mfa=automation)' : 'locked (mfa=publish)'}. Nothing was changed.`)
  }
  const { done, failed } = await applyLocks(targets, { apply: opts.apply, otp: opts.otp, unlock: opts.unlock, sleepMs: opts.sleepMs })
  if (opts.apply) {
    console.log(`\n${opts.unlock ? 'unlocked' : 'locked'} ${done.length}, failed ${failed.length}`)
    if (failed.length) console.log(`failed: ${failed.join(' ')}\nRe-run with --only ${failed.join(',')}`)
    process.exit(failed.length ? 1 : 0)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`error: ${err?.message ?? err}`)
    process.exit(2)
  })
}
