/**
 * The program files a confined agent needs when Node itself lives in the
 * operator's home.
 *
 * The confinement denies `$HOME`. A Node installed there (the bootstrap
 * installer's `~/.agentproto/node`, or any per-user Node) can then not read its
 * own `npx`, and an agent CLI installed in `~/.agentproto/npm` can not read its
 * own code: the child dies before the protocol handshake. This module names the
 * program files, and only those, as READ-only grants.
 *
 * Everything starts from the REAL path of what is launched, so no version
 * manager has to be known here. What may be granted is a closed list:
 *
 *   - the node binary, and `lib/node_modules` of the prefix it sits in;
 *   - `lib/node_modules` and `bin` of `~/.agentproto/npm`, when the launch uses them.
 *
 * The rest of `~/.agentproto` holds credentials and session data, and is never
 * granted.
 */
import { realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path"

export interface ConfinedNodeLaunch {
  /** The command being confined: an absolute path, or a name found on `path`. */
  bin: string
  args: readonly string[]
  /** The child's PATH. */
  path: string | undefined
  /** Closed subtrees: a grant that overlaps one is dropped. */
  hidden?: readonly string[]
  /** What the caller opens again inside a closed subtree: a grant within one stays. */
  reopened?: readonly string[]
  home?: string
  /** The node running this process. */
  execPath?: string
}

const real = (p: string): string | undefined => {
  try {
    return realpathSync(p)
  } catch {
    return undefined
  }
}

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** `p` is `dir` or below it. */
const within = (p: string, dir: string): boolean => {
  const rel = relative(dir, p)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** The first file called `name` on `path`, as the child will find it. */
function onPath(name: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? "").split(delimiter)) {
    if (isAbsolute(dir) && isFile(join(dir, name))) return join(dir, name)
  }
  return undefined
}

/** Drops every grant that overlaps a closed subtree: in both confinements a
 *  grant by name wins over a hidden zone, so it would re-open it. A grant that
 *  is inside what the caller itself opens again there re-opens nothing. */
export function outsideHidden(
  grants: readonly string[],
  hidden: readonly string[] | undefined,
  reopened: readonly string[] = [],
): string[] {
  const closed = (hidden ?? []).map(h => real(h) ?? h)
  const open = reopened.map(r => real(r) ?? r)
  return grants.filter(p =>
    !closed.some(h => within(h, p) || (within(p, h) && !open.some(r => within(p, r) && within(r, h)))))
}

/**
 * Read-only grants for this launch, as real paths. Empty when nothing it runs
 * is in the home, and also when any computed path is the home, `~/.agentproto`
 * or a directory above one of them: a surprising layout opens nothing.
 *
 * `~/.agentproto` may be a link to another place. The same rules then hold for
 * the place it leads to, and each grant there is also named through the link:
 * bubblewrap shows only the names that are bound, and the PATH uses that one.
 */
export function confinedNodeReadPaths(launch: ConfinedNodeLaunch): string[] {
  const home = real(launch.home ?? homedir())
  if (home === undefined) return []
  const linked = join(home, ".agentproto")
  const agentproto = real(linked) ?? linked
  // A link to the home, or above it, would make every place under it look granted.
  if (within(home, agentproto)) return []
  const execPath = launch.execPath ?? process.execPath

  const bin = isAbsolute(launch.bin) ? launch.bin : onPath(launch.bin, launch.path)
  // `npx` next to our own node belongs to that node, whichever one runs it.
  const nodes = [
    ...(bin !== undefined && dirname(bin) === dirname(execPath) ? [execPath] : []),
    ...(bin !== undefined && basename(bin) === "node" ? [bin] : []),
    onPath("node", launch.path),
  ]
  const grants = new Set<string>()
  for (const candidate of nodes) {
    const node = candidate === undefined ? undefined : real(candidate)
    if (node === undefined || basename(node) !== "node" || !isFile(node)) continue
    grants.add(node)
    if (basename(dirname(node)) !== "bin") continue
    const modules = join(dirname(dirname(node)), "lib", "node_modules")
    // A link that leads somewhere else is not this Node's module directory.
    if (real(modules) === modules) grants.add(modules)
  }

  const npm = join(agentproto, "npm")
  const npmModules = join(npm, "lib", "node_modules")
  const launched = [bin, ...launch.args].map(p => (p !== undefined && isAbsolute(p) ? real(p) : undefined))
  if (launched.some(p => p !== undefined && within(p, npmModules))) {
    for (const dir of [npmModules, join(npm, "bin")]) if (real(dir) === dir) grants.add(dir)
  }

  const inHome = [...grants].filter(p => within(p, home) || within(p, agentproto))
  if ([...grants].some(p => within(home, p) || within(agentproto, p))) return []
  const open = outsideHidden(inHome, launch.hidden, launch.reopened)
  if (agentproto === linked) return open
  return open.flatMap(p => (within(p, agentproto) ? [p, join(linked, relative(agentproto, p))] : [p]))
}
