/**
 * The daemon's own directory, closed to the sessions of apps wherever it really is.
 *
 * The OS sandbox closes the user's home. It judges the real place of a file, so what a link in the home leads to is not closed by
 * that: `~/.agentproto` itself, or a directory in it, moved to another disk. Everything there is hidden, and only the names of
 * {@link REOPENED} are read again. A file added later is therefore closed until it is named here. What a session needs of its own
 * (its adapter configuration, the zones of its app) is granted by name at launch, and wins over a hidden zone.
 *
 * Contract: the links followed are the directory itself and its direct entries. One placed deeper is not looked for, since this runs
 * at every start and `sessions/` alone can hold a hundred thousand entries. The daemon makes none there: to move data to another
 * disk, link a direct entry.
 */

import { existsSync, readdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { canonicalizePath } from "@agentproto/command-sandbox"
import { agentprotoHome, agentprotoHomeFor } from "../agentproto-home.js"

/** Program files and settings an agent or its shell reads to start: the installed Node and agent programs, the shims, and the settings of the command guard. */
const REOPENED: readonly string[] = [
  "node/bin", "node/lib/node_modules", "npm/bin", "npm/lib/node_modules", "shims",
  ...["mode", "slots", "host-wait", "max-wait", "broad", "heavy-packages", "slot-locks", "admissions"].map(name => `command-guard/${name}`),
]
/** Entries that hold installed programs: as a link of its own, one leads to a program directory of this machine, not to the daemon's data. */
const PROGRAMS: ReadonlySet<string> = new Set(["node", "npm"])

const within = (p: string, dir: string): boolean => {
  const rel = relative(dir, p)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

const real = (p: string): string | undefined => {
  try { return realpathSync(p) } catch { return undefined }
}

const linksIn = (dir: string): string[] => {
  try { return readdirSync(dir, { withFileTypes: true }).filter(e => e.isSymbolicLink() && !PROGRAMS.has(e.name)).map(e => join(dir, e.name)) } catch { return [] }
}

/** Real paths to hide, and those to read again inside them. Both empty when the directory and its direct entries are really in the user's home. */
export function daemonHomeZones(): { hidden: string[]; reopened: string[] } {
  const userHome = canonicalizePath(homedir())
  const homes = [...new Set([agentprotoHome(), agentprotoHomeFor({}, homedir())].map(p => canonicalizePath(p)))].filter(p => existsSync(p))
  // In the user's home: already closed. Above it: closing that would close everything.
  const elsewhere = (p: string | undefined): p is string => p !== undefined && !within(p, userHome) && !within(userHome, p)
  const links = homes.flatMap(linksIn).map(link => ({ link, target: real(link) })).filter((l): l is { link: string; target: string } => elsewhere(l.target))
  const hidden = [...new Set([...homes.filter(elsewhere), ...links.map(l => l.target)])]
  const reopened = homes.flatMap(home => REOPENED.flatMap(name => {
    const [entry = "", ...rest] = name.split("/")
    // The entry itself may be a link to another disk, as long as nothing else of the daemon is there.
    const moved = links.find(l => l.link === join(home, entry))?.target
    const others = [...homes, ...links.filter(l => l.link !== join(home, entry)).map(l => l.target)]
    if (moved !== undefined && others.some(o => within(o, moved) || within(moved, o))) return []
    const p = join(moved ?? join(home, entry), ...rest)
    // Only a name that is really there: a link inside it could lead to a closed file.
    return hidden.some(h => within(p, h)) && real(p) === p ? [p] : []
  }))
  return { hidden, reopened }
}
