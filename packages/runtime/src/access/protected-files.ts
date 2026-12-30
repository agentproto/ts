/**
 * What the daemon's tools are kept away from in an agentproto home. What is in a
 * home is closed unless it is named open:
 *
 *  - writing: only below `WRITABLE_FOLDERS`, and below the `data` folders of the
 *    apps installed in `apps/`;
 *  - reading and copying: a file directly in a home only when `READABLE_FILES`
 *    names it; a folder unless its name is, or starts with, a closed one.
 *
 * The names in `SECRETS` and `RECORDS` are also followed where they really lead
 * (a link out of the home, a hard link), as are the links to files found in a
 * home, and a folder that contains one of them is not removed, moved or copied
 * whole.
 *
 * EVERY tool that writes at, reads from or copies a path its caller chose calls
 * `refuseProtectedPath` or `refuseSecretRead` on the path it is about to use
 * (`protected-files-tools.test.ts` lists them).
 *
 * Paths are compared by where they really lead: symbolic links (dangling ones
 * too) and `..` are followed, existing files and folders are matched by their
 * identity on disk (so another spelling or a second mount point is the same
 * file), and the part that does not exist yet ignores case, as the usual macOS
 * and Windows disks do.
 *
 * Limit: this binds the daemon's tools. A program with a terminal, running as
 * the same user, reads and writes these files directly.
 */

import { lstatSync, readdirSync, readlinkSync, statSync } from "node:fs"
import { copyFile, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, parse, resolve } from "node:path"
import { agentprotoHome } from "../agentproto-home.js"

const NOT_WRITTEN = "is, or contains, something this host keeps to itself: no tool writes there"
const NOT_READ = "holds or contains a secret of this host: no tool reads or copies it"

export class ProtectedPathError extends Error {
  constructor(path: string, why: string = NOT_WRITTEN) {
    super(`"${path}" ${why}`)
    this.name = "ProtectedPathError"
  }
}

/** What authenticates, by its name under a home. Directories count with all below them. */
const SECRETS = [
  "adapter-config", // each session's harness folder: its token file, MCP config and credentials
  "auth-profiles.json",
  "auth-providers.json",
  "backups",
  "browser",
  "bureau",
  "camofox-profiles",
  "chrome-mcp",
  "chrome-profile",
  "credentials.json",
  "config.json", // holds API keys, tokens and webhook secrets
  "daemons", // runtime records, each with the daemon's bearer token
  "device-access.json",
  "entitlements",
  "hosts.json",
  "identity.json",
  "imported-mcps.json",
  "inbound-endpoints.json",
  "ingress-identity.json",
  "join-tokens.json",
  "keychain-dpapi",
  "keychain-file",
  "keys",
  "llm-endpoints.json",
  "mcp-credentials",
  "mcp-mrtr",
  "notify.json",
  "operator-credential",
  "owner-launcher.key",
  "pair-credentials.json",
  "pairings.json",
  "providers.json",
  "reach",
  "runtime.json",
  "secrets-vault",
  "sentinel-feeds.json",
  "sentinel-webhooks.json",
  "sentinels-secrets.json",
  "session-credentials.json",
  "tunnels.json",
]

/** What is read but never written: who gets in, what was approved, what gets run. */
const RECORDS = [
  "access",
  "allowed-commands.json",
  "anonymous-operator-state.json",
  "app-device-grants.json",
  "approvals",
  "apps.json",
  "bin",
  "bundles.json",
  "command-guard",
  "config.json.lock",
  "cron-jobs.json",
  "harness-presets.json",
  "hooks",
  "host-guard",
  "logs/access-audit.jsonl",
  "orchestrator-scopes.json",
  "origin-as-token-state.json",
  "owner-opening",
  "policies.json",
  "presets.json",
  "routine-consent.json",
  "routine-jobs.json",
  "sentinels.json",
  "shims",
  "workspaces.json",
]

/** The folders of a home where tools write: apps' data and state, and the places work is done in. */
const WRITABLE_FOLDERS = new Set(["app-data", "app-state", "runs", "workspaces", "worktrees"])

/** The files directly in a home a tool may read: records that hold no secret. */
const READABLE_FILES = new Set(["apps.json", "cron-jobs.json", "policies.json", "routine-jobs.json", "workspaces.json"])

/** No folder of a home whose name starts with one of these is read: their copies neither. */
const CLOSED_FOLDERS = [
  "adapter-config",
  "backup",
  "browser",
  "bureau",
  "camofox",
  "chrome-",
  "daemons",
  "entitlements",
  "keychain-",
  "keys",
  "mcp-credentials",
  "mcp-mrtr",
  "reach",
  "secrets",
  "upgrade-backup",
]

const closedFolder = (name: string): boolean => name.includes("-creds") || CLOSED_FOLDERS.some(closed => name.startsWith(closed))

/** `rest`: the names that lead from a home to what a tool would write. */
function writable(rest: readonly string[]): boolean {
  const [top, , ...deeper] = rest
  // An app installed before it had a data dir keeps its data in its own folder.
  return WRITABLE_FOLDERS.has(top!) || (top === "apps" && deeper.some(name => name === "data" || name.startsWith("data.")))
}

/** This daemon's home, and the default one: another daemon's secrets are no less secret. Read at each call. */
const homes = (): string[] => [...new Set([agentprotoHome(), join(homedir(), ".agentproto")])]

/**
 * The entries of a home its names do not list: the `<family>-creds` folders, and
 * the links that lead to a file, which is closed like what stands in the home.
 */
function found(home: string, open: (name: string) => boolean): string[] {
  try {
    return readdirSync(home, { withFileTypes: true })
      .filter(entry => {
        const name = fold(entry.name)
        if (name.includes("-creds")) return true
        if (!entry.isSymbolicLink() || open(name)) return false
        try {
          return statSync(join(home, entry.name)).isFile()
        } catch {
          return true // leads nowhere yet: a write would make the file
        }
      })
      .map(entry => join(home, entry.name))
  } catch {
    return []
  }
}

/** The named secrets of the homes, followed where they lead. */
export function secretPaths(): string[] {
  return homes().flatMap(home => [...SECRETS.map(name => join(home, name)), ...found(home, name => READABLE_FILES.has(name))])
}

/** The named secrets and records of the homes. */
export function protectedPaths(): string[] {
  return [...new Set([...secretPaths(), ...homes().flatMap(home => [...RECORDS.map(name => join(home, name)), ...found(home, () => false)])])]
}

/**
 * The protected paths, each also as the system resolves it, with the links
 * followed on the way: what a comparison by name needs.
 */
export function protectedPathSpellings(): string[] {
  const spellings = protectedPaths().flatMap(path => {
    const links: string[] = []
    return [path, physical(path, links), ...links]
  })
  return [...new Set(spellings)]
}

const SEPARATOR = process.platform === "win32" ? /[\\/]/ : /\//
const MAX_LINKS = 40

/**
 * `path` with every link followed and every `..` applied where it stands, as the
 * system does it. `followed` collects where each link followed on the way is.
 */
function physical(path: string, followed?: string[], links = 0): string {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}/${path}`
  const { root } = parse(absolute)
  let real = root
  for (const segment of absolute.slice(root.length).split(SEPARATOR)) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      real = dirname(real)
      continue
    }
    const next = join(real, segment)
    let target: string
    try {
      target = readlinkSync(next)
    } catch {
      real = next
      continue
    }
    if (links >= MAX_LINKS) throw new ProtectedPathError(path)
    followed?.push(next)
    real = physical(isAbsolute(target) ? target : `${real}/${target}`, followed, links + 1)
  }
  return real
}

const fold = (name: string): string => name.normalize("NFC").toUpperCase().toLowerCase()

/**
 * For each existing file or folder on the way to `path`: its identity on disk,
 * and what is left of the path below it. `stat` is `lstatSync` to name a link
 * itself rather than where it leads.
 */
function anchors(path: string, stat: typeof statSync | typeof lstatSync = statSync): Map<string, string[]> {
  const found = new Map<string, string[]>()
  const below: string[] = []
  for (let at = path; ; at = dirname(at)) {
    try {
      const { dev, ino } = stat(at, { bigint: true })!
      found.set(`${dev}:${ino}`, [...below])
    } catch {
      // Not there: only its name can be compared.
    }
    if (dirname(at) === at) return found
    below.unshift(fold(at.slice(dirname(at).length).replace(SEPARATOR, "")))
  }
}

/** Whether `inner` is `outer` or lies below it. */
function atOrBelow(inner: Map<string, string[]>, outer: Map<string, string[]>): boolean {
  return [...outer].some(([identity, names]) => {
    const own = inner.get(identity)
    return own !== undefined && names.every((name, i) => own[i] === name)
  })
}

/** The names that lead to `target` from the innermost home it lies in, if it lies in one. */
function inHome(target: Map<string, string[]>): string[] | undefined {
  let innermost: string[] | undefined
  for (const home of homes()) {
    for (const [identity, names] of anchors(physical(home))) {
      const own = target.get(identity)
      if (own === undefined || !names.every((name, i) => own[i] === name)) continue
      const rest = own.slice(names.length)
      if (innermost === undefined || rest.length < innermost.length) innermost = rest
      break
    }
  }
  return innermost
}

const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** What a home keeps closed by its place alone, known or not. */
function closedByPlace(real: string, rest: readonly string[], why: string): boolean {
  if (why === NOT_WRITTEN) return !writable(rest)
  const name = rest[0]!
  return rest.length > 1 || isFolder(real) ? closedFolder(name) : !READABLE_FILES.has(name)
}

function refuse(path: string, held: readonly string[], subtree: boolean, why: string): void {
  // As given, and with `..` applied on the text first: a caller may act on either.
  for (const spelling of new Set([path, resolve(path)])) {
    const real = physical(spelling)
    const target = anchors(real)
    const rest = inHome(target)
    // The home itself is judged by what it contains, below.
    if (rest !== undefined && rest.length > 0 && closedByPlace(real, rest, why)) throw new ProtectedPathError(path, why)
    for (const one of held) {
      const links: string[] = []
      const guarded = anchors(physical(one, links))
      const holds = subtree && [guarded, ...links.map(link => anchors(link, lstatSync))].some(at => atOrBelow(at, target))
      if (atOrBelow(target, guarded) || holds) throw new ProtectedPathError(path, why)
    }
  }
}

/**
 * Throws `ProtectedPathError` when writing at `path` would touch a protected
 * file. `subtree`: the act removes, moves or fills everything below `path`, so a
 * folder that CONTAINS a protected file is refused too, as is one that holds a
 * link the way to such a file goes through.
 */
export function refuseProtectedPath(path: string, opts: { subtree?: boolean } = {}): void {
  refuse(path, protectedPaths(), opts.subtree === true, NOT_WRITTEN)
}

/** The same for reading or copying a secret. `subtree`: everything below `path` is read. */
export function refuseSecretRead(path: string, opts: { subtree?: boolean } = {}): void {
  refuse(path, secretPaths(), opts.subtree === true, NOT_READ)
}

/** For an act that answers with a result: why it may not read all of this folder, if it may not. */
export function secretRefusal(folder: string): string | undefined {
  try {
    refuseSecretRead(folder, { subtree: true })
  } catch (err) {
    if (err instanceof ProtectedPathError) return err.message
    throw err
  }
  return undefined
}

/**
 * For an act that answers with a result: why it may not move, delete or fill one
 * of these folders, if it may not. Every SOURCE of a rename is one of them: a
 * folder moved away takes the protected files out of the places protected here.
 */
export function protectedRefusal(...folders: ReadonlyArray<string | undefined>): string | undefined {
  try {
    for (const folder of folders) if (folder !== undefined) refuseProtectedPath(folder, { subtree: true })
  } catch (err) {
    if (err instanceof ProtectedPathError) return err.message
    throw err
  }
  return undefined
}

/** What `workflow_publish` answers when `publishFile` throws. */
export function publishFailure(err: unknown): { ok: false; error: "protected_destination" | "artifact_not_found"; message: string } {
  if (err instanceof ProtectedPathError) return { ok: false, error: "protected_destination", message: err.message }
  return { ok: false, error: "artifact_not_found", message: `failed to read/copy artifact file: ${err instanceof Error ? err.message : String(err)}` }
}

/** Copies a run's artifact to the destination its caller chose. */
export async function publishFile(source: string, destination: string): Promise<void> {
  refuseProtectedPath(destination)
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(source, destination)
}
