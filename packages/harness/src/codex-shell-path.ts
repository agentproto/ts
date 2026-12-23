/**
 * Keep the command guard's PATH shims in front of the commands Codex runs.
 *
 * Codex runs a command as `<login shell> -lc '<cmd>'`, and its shell snapshot
 * replays the startup files: the PATH its process inherited comes out reordered,
 * the real tools ahead of the shims. A PATH in its `shell_environment_policy.set`
 * is applied after the snapshot, so it is the one that holds.
 *
 * It travels in the session's inline JSON config (`CODEX_CONFIG`). Codex merges
 * that layer key by key over its config files, so the user's own
 * `[shell_environment_policy.set]` table keeps its other keys, no file is
 * written, and no TOML has to be composed or escaped here.
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, isAbsolute, join } from "node:path"
import { parse as parseToml } from "smol-toml"

export const CODEX_CONFIG_ENV = "CODEX_CONFIG"
/**
 * The runtime sets this variable together with a PATH led by the shims, and
 * only then: guard off, or shims that could not be prepared, leaves it out.
 */
export const GUARDED_SESSION_ENV = "AGENTPROTO_COMMAND_GUARD_TOP_WAIT"

const POLICY_KEY = "shell_environment_policy"

type Table = Record<string, unknown>

function asTable(v: unknown): Table {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Table) : {}
}

function parseJsonTable(raw: string): Table | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Table) : undefined
  } catch {
    return undefined
  }
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined
}

/**
 * The inline config's policy as one nested table. Codex also accepts dotted
 * keys there (`"shell_environment_policy.set": {...}`) but applies the keys in
 * no fixed order, so one left beside the nested table could erase it, or be
 * erased by it.
 */
function takePolicy(config: Table): { policy: Table; rest: Table } {
  const { [POLICY_KEY]: nested, ...rest } = config
  const policy = { ...asTable(nested) }
  const dotted = Object.keys(rest).filter(k => k.startsWith(`${POLICY_KEY}.`)).sort()
  for (const key of dotted) {
    const parts = key.slice(POLICY_KEY.length + 1).split(".")
    const last = parts.pop()!
    let table = policy
    for (const part of parts) table = table[part] = { ...asTable(table[part]) }
    table[last] = rest[key]
    delete rest[key]
  }
  return { policy, rest }
}

/** The variables the user's own Codex config file sets for its commands. */
function userConfigSet(env: Record<string, string | undefined>): Table {
  const home = env.CODEX_HOME && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(env.HOME || homedir(), ".codex")
  try {
    const config = parseToml(readFileSync(join(home, "config.toml"), "utf8"))
    return asTable(asTable(config[POLICY_KEY]).set)
  } catch {
    // No file, or one Codex itself will refuse.
    return {}
  }
}

const GUARD_VARIABLE = /^AGENTPROTO_(COMMAND_GUARD|GH_PROVENANCE)(_|$)/

/**
 * The guard settings a config `set` table carries, each put back to the value
 * the session was given. The Codex app reads the same file: settings written
 * there for the app must not change a session the host guards. One the session
 * does not carry becomes empty, which the shims read as not set.
 */
function sessionGuardVariables(set: Table, env: Record<string, string | undefined>): Record<string, string> {
  const names = Object.keys(set).filter(name => GUARD_VARIABLE.test(name))
  return Object.fromEntries(names.map(name => [name, env[name] ?? ""]))
}

/**
 * The `CODEX_CONFIG` value that gives the session's commands `sessionEnv.PATH`,
 * or undefined to leave the spawn alone. `sessionEnv` is what the host passed
 * for this session, `env` the final spawn env. A PATH the user set for Codex
 * commands stays, behind the shim directory; guard settings found beside it do
 * not (see `sessionGuardVariables`). Node's own directory closes the
 * list, as it does on the spawn's PATH: this value replaces that one, and a
 * daemon with a minimal PATH would leave `#!/usr/bin/env node` tools without it.
 */
export function codexGuardedPathConfig(
  sessionEnv: Record<string, string | undefined> | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  const guardedPath = sessionEnv?.PATH
  if (!guardedPath || !sessionEnv?.[GUARDED_SESSION_ENV]) return undefined
  const prior = env[CODEX_CONFIG_ENV]
  const config = prior ? parseJsonTable(prior) : {}
  if (!config) {
    console.warn(
      `[agent-cli] codex: ${CODEX_CONFIG_ENV} is not a JSON object: ` +
        "the command guard PATH is not delivered to this session's commands.",
    )
    return undefined
  }
  const { policy, rest } = takePolicy(config)
  const set = asTable(policy.set)
  const fileSet = userConfigSet(env)
  const userPath = nonEmptyString(set.PATH) ?? nonEmptyString(fileSet.PATH)
  const shimDir = guardedPath.split(delimiter)[0]!
  const dirs =
    userPath === undefined
      ? guardedPath.split(delimiter)
      : [shimDir, ...userPath.split(delimiter).filter(dir => dir !== shimDir)]
  const nodeDir = dirname(process.execPath)
  const path = (dirs.includes(nodeDir) ? dirs : [...dirs, nodeDir]).join(delimiter)
  return JSON.stringify({ ...rest, [POLICY_KEY]: { ...policy, set: { ...set, ...sessionGuardVariables({ ...fileSet, ...set }, env), PATH: path } } })
}
