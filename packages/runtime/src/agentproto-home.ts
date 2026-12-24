/**
 * The one place that decides where the daemon keeps its state.
 *
 * `$AGENTPROTO_HOME` when set (a test daemon, a second install), else
 * `~/.agentproto`. Every default path under the home (sessions, sandbox
 * ledger, workspaces, rules, brain, credentials, ...) derives from this: a
 * daemon given its own home must never read or write the default one.
 *
 * Read at call time, not import time, so a test can point it somewhere else
 * after the module loaded.
 */

import { homedir } from "node:os"
import { join, resolve } from "node:path"

export function agentprotoHome(): string {
  return agentprotoHomeFor(process.env, homedir())
}

/** The same decision for an environment and a home that are given (a caller that is handed them, a test): a blank `AGENTPROTO_HOME` counts as not set. */
export function agentprotoHomeFor(env: NodeJS.ProcessEnv, home: string): string {
  const own = env.AGENTPROTO_HOME
  return own !== undefined && own.trim() !== "" ? resolve(own) : join(home, ".agentproto")
}

/**
 * Expand a leading `~` the way config values are written. `~/.agentproto` (and
 * anything under it) is the daemon home, so it follows `$AGENTPROTO_HOME`;
 * any other `~/x` is the user's real home, which is shared on purpose (other
 * tools' own config, e.g. `~/.claude`).
 */
export function expandHomePath(raw: string): string {
  if (raw === "~") return homedir()
  if (raw === "~/.agentproto") return agentprotoHome()
  if (raw.startsWith("~/.agentproto/")) return join(agentprotoHome(), raw.slice("~/.agentproto/".length))
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2))
  return raw
}

/** `agentprotoHome()` joined with `segments`. */
export function agentprotoPath(...segments: string[]): string {
  return join(agentprotoHome(), ...segments)
}
