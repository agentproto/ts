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

import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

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

/** Prepare the default state directory without following a symlink or tightening a mount. */
export function ensureDefaultAgentprotoHome(): void {
  if (process.platform === "win32") return
  const uid = process.getuid?.()
  if (uid === undefined || process.env.AGENTPROTO_HOME?.trim()) return
  const path = agentprotoHome()
  try {
    mkdirSync(path, { mode: 0o700, recursive: true })
    const home = lstatSync(path)
    if (!home.isDirectory() || home.uid !== uid || (home.mode & 0o7777) === 0o700) return
    const parent = statSync(dirname(path))
    if (home.dev !== parent.dev || home.ino === parent.ino || isLinuxMountPoint(path)) return

    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      const opened = fstatSync(fd)
      if (opened.dev === home.dev && opened.ino === home.ino && opened.uid === uid) fchmodSync(fd, 0o700)
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "EPERM" && code !== "EACCES" && code !== "ELOOP" && code !== "ENOENT") throw error
  }
}

function isLinuxMountPoint(path: string): boolean {
  if (process.platform !== "linux") return false
  const canonical = realpathSync(path)
  try {
    // Compare mount paths too: bind mounts can share the parent device number.
    return readFileSync("/proc/self/mountinfo", "utf8").split("\n").some(line => {
      const mountPath = line.split(" ", 6)[4]
      return mountPath?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))) === canonical
    })
  } catch {
    // Leave existing directory permissions alone if the mount table is unavailable.
    return true
  }
}
