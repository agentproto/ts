#!/usr/bin/env node
/**
 * check-home-paths: no source derives a state path from the user's home
 * without going through `agentprotoHome()`.
 *
 * `agentprotoHome()` (packages/runtime/src/agentproto-home.ts) is the one place that decides where the daemon keeps its state:
 * `$AGENTPROTO_HOME` when set, else `~/.agentproto`. A line that writes `homedir()` and `".agentproto"` side by side, without
 * `AGENTPROTO_HOME`, rebuilds that rule by hand and reads the default home from a daemon that was given its own.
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
 */
export const ON_PURPOSE = [/^cli\/src\/commands\/daemon(\/|\.ts$)/, /^cli\/src\/onboarding\//, /^runtime\/src\/agentproto-home\.ts$/]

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

/** Every offending line under `<root>/packages/<pkg>/src`, as `packages-relative-path:line: text`. */
export function offendersOf(root) {
  const packagesDir = join(root, 'packages')
  const out = []
  for (const pkg of PACKAGES) {
    for (const file of walk(join(packagesDir, pkg, 'src'))) {
      if (!file.endsWith('.ts') || SKIPPED_FILES.test(file)) continue
      const rel = relative(packagesDir, file)
      if (ON_PURPOSE.some((re) => re.test(rel))) continue
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (isOffending(line)) out.push(`packages/${rel}:${i + 1}: ${line.trim()}`)
        })
    }
  }
  return out
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--root')
  const root = at > -1 ? process.argv[at + 1] : join(fileURLToPath(new URL('.', import.meta.url)), '..')
  const offenders = offendersOf(root)
  if (offenders.length > 0) {
    console.error('check-home-paths failed: a state path is derived from homedir() without AGENTPROTO_HOME.')
    console.error('Write agentprotoHome() (or agentprotoPath(...), from @agentproto/runtime/agentproto-home) instead of building the default home by hand:')
    for (const o of offenders) console.error(`  - ${o}`)
    process.exit(1)
  }
  console.log('No state path is derived from homedir() without AGENTPROTO_HOME.')
}
