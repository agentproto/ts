#!/usr/bin/env node
/**
 * check-home-paths: no source derives a state path from the user's home
 * without going through `agentprotoHome()`.
 *
 * `agentprotoHome()` (packages/runtime/src/agentproto-home.ts) is the one place that decides where the daemon keeps its state:
 * `$AGENTPROTO_HOME` when set, else `~/.agentproto`. A line that writes `homedir()` and `".agentproto"` side by side, without
 * `AGENTPROTO_HOME`, rebuilds that rule by hand and reads the default home from a daemon that was given its own.
 *
 * Limit: it only sees `homedir()` and `".agentproto"` written on the same line. A path built across several lines, or from a
 * home kept in a variable, is not seen.
 *
 * Reads production sources of the packages below. Node built-ins only, so it runs on every PR with the other repo gates
 * (`scripts/checks.registry.mjs`), whichever packages the PR touched.
 *
 * Usage: node scripts/check-home-paths.mjs [--root <dir>]
 * Exit: 0 clean, 1 an offending line.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Packages whose sources are read. */
export const PACKAGES = ['runtime', 'cli', 'auth', 'providers-store', 'inference-endpoint', 'worktree', 'provider-kit', 'sentinel']

/**
 * Files that keep `~/.agentproto` on purpose (paths relative to `packages/`): the OS service definitions (launchd, systemd,
 * Task Scheduler) and the interactive onboarding wizard describe the machine's own install, not a daemon's state.
 * `auth/src/home-scope.ts` compares the configured home with the default one, to keep the default home's credential slot names
 * unchanged: it needs the default path itself, never a state path to read or write.
 */
export const ON_PURPOSE = [/^cli\/src\/commands\/daemon(\/|\.ts$)/, /^cli\/src\/onboarding\//, /^runtime\/src\/agentproto-home\.ts$/, /^auth\/src\/home-scope\.ts$/]

const SKIPPED_FILES = /__tests__|__fixtures__|\.test\.ts$|\.d\.ts$/

/** True when a source line builds the default home by hand. */
export function isOffending(line) {
  if (/^\s*(\/\/|\*|\/\*)/.test(line)) return false
  return /homedir\(\)[^\n]{0,60}["']\.agentproto["']/.test(line) && !/AGENTPROTO_HOME/.test(line)
}

function walk(dir, acc = []) {
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, acc)
    else acc.push(p)
  }
  return acc
}

/**
 * What the check read: every offending line under `<root>/packages/<pkg>/src` (as `packages-relative-path:line: text`), and the listed
 * packages it read no source file of (absent, or without a `.ts` file): a check that reads nothing is not green.
 */
export function scan(root) {
  const packagesDir = join(root, 'packages')
  const offenders = []
  const unread = []
  for (const pkg of PACKAGES) {
    let read = 0
    for (const file of walk(join(packagesDir, pkg, 'src'))) {
      if (!file.endsWith('.ts') || SKIPPED_FILES.test(file)) continue
      const rel = relative(packagesDir, file)
      if (ON_PURPOSE.some((re) => re.test(rel))) continue
      read++
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (isOffending(line)) offenders.push(`packages/${rel}:${i + 1}: ${line.trim()}`)
        })
    }
    if (read === 0) unread.push(pkg)
  }
  return { offenders, unread }
}

export const offendersOf = (root) => scan(root).offenders

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--root')
  const root = at > -1 ? process.argv[at + 1] : join(fileURLToPath(new URL('.', import.meta.url)), '..')
  const { offenders, unread } = scan(root)
  if (unread.length > 0) {
    console.error(`check-home-paths failed: no source file was read for ${unread.join(', ')}. A listed package that is absent or empty makes this check read nothing: fix PACKAGES in scripts/check-home-paths.mjs.`)
    process.exit(1)
  }
  if (offenders.length > 0) {
    console.error('check-home-paths failed: a state path is derived from homedir() without AGENTPROTO_HOME.')
    console.error('Write agentprotoHome() (or agentprotoPath(...), from @agentproto/runtime/agentproto-home) instead of building the default home by hand:')
    for (const o of offenders) console.error(`  - ${o}`)
    process.exit(1)
  }
  console.log('No state path is derived from homedir() without AGENTPROTO_HOME.')
}
