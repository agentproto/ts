#!/usr/bin/env node
/**
 * checks: run one group of repo gates from scripts/checks.registry.mjs.
 *
 *   node scripts/checks.mjs --group pr        run the group, stop at the first failure
 *   node scripts/checks.mjs --group pr --list print the group's commands, run nothing
 *   node scripts/checks.mjs --registry <file> use another registry module (tests)
 *
 * Exit behaviour matches the workflow steps the registry replaces: entries
 * run in order from the repository root, without a shell; the first entry
 * that exits non-zero stops the run and the runner exits with that same code
 * (127 when the command cannot be started, 128 + signal number when it is
 * killed, as bash reports them). An unknown or empty group exits 2.
 */
import { spawnSync } from 'node:child_process'
import { constants } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Exit code of a spawnSync result, as bash would report it. */
export function exitCodeOf(res) {
  if (res.error) return 127
  if (res.signal) return 128 + (constants.signals[res.signal] ?? 0)
  return res.status ?? 1
}

const quote = (arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`)
export const render = (cmd) => cmd.map(quote).join(' ')

/**
 * Run the entries in order, stop at the first non-zero exit.
 * @returns {{ code: number, failed?: { id: string, step: string, cmd: string[] }, ran: string[] }}
 */
export function runChecks(entries, { cwd = ROOT, log = console.log, gha = process.env.GITHUB_ACTIONS === 'true', spawn = spawnSync } = {}) {
  const ran = []
  for (const entry of entries) {
    const line = render(entry.cmd)
    log(gha ? `::group::${entry.step}: ${line}` : `\n== ${entry.id} (${entry.step}): ${line}`)
    const res = spawn(entry.cmd[0], entry.cmd.slice(1), { cwd, stdio: 'inherit' })
    if (gha) log('::endgroup::')
    ran.push(entry.id)
    const code = exitCodeOf(res)
    if (code !== 0) {
      const why = res.error ? `could not start (${res.error.code ?? res.error.message})` : `exited ${code}`
      log(`${gha ? '::error::' : ''}${entry.step} failed: \`${line}\` ${why}`)
      return { code, failed: entry, ran }
    }
  }
  return { code: 0, ran }
}

function parseArgs(argv) {
  const out = { group: null, list: false, registry: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--group') out.group = argv[++i] ?? null
    else if (a.startsWith('--group=')) out.group = a.slice('--group='.length)
    else if (a === '--registry') out.registry = argv[++i] ?? null
    else if (a.startsWith('--registry=')) out.registry = a.slice('--registry='.length)
    else if (a === '--list') out.list = true
    else throw new Error(`unknown argument: ${a}`)
  }
  return out
}

export async function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (err) {
    console.error(`checks: ${err.message}`)
    return 2
  }
  const registryUrl = args.registry ? pathToFileURL(resolve(args.registry)).href : new URL('./checks.registry.mjs', import.meta.url).href
  const { CHECKS } = await import(registryUrl)
  const groups = [...new Set(CHECKS.map((c) => c.group))]
  const entries = CHECKS.filter((c) => c.group === args.group)
  if (!args.group || entries.length === 0) {
    console.error(`checks: --group must be one of: ${groups.join(', ')}${args.group ? ` (got "${args.group}")` : ''}`)
    return 2
  }
  if (args.list) {
    for (const e of entries) console.log(`${e.id}\t${render(e.cmd)}`)
    return 0
  }
  const { code, ran } = runChecks(entries)
  if (code === 0) console.log(`\nchecks: group "${args.group}" passed (${ran.length} checks).`)
  return code
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
