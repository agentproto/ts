/**
 * What the daemon's tools are kept away from in an agentproto home. What is in a
 * home is closed unless it is named open, for reading as for writing:
 *
 *  - writing: only below `WRITABLE_FOLDERS`, and below the data folder of an app
 *    installed in `apps/` (`apps/<slug>/data`, its `data.migrated-*` and
 *    `data.rolled-back-*`); never a run's `journal.json` (nor removing or moving
 *    what holds one) or an app's ledger (any `<app>/events.jsonl` below
 *    `app-state/`, and `<app>/state/events.jsonl` below `app-data/`), which
 *    only the ledger's own functions append to;
 *  - reading and copying: a file directly in a home only when `READABLE_FILES`
 *    names it; below a folder only when `READABLE_FOLDERS` names it.
 *
 * Where a home links an entry elsewhere, what it leads to is judged as the entry
 * of that name, however it is reached; a closed verdict wins over an open one.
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

import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from "node:fs"
import { copyFile, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path"
import { agentprotoHome, agentprotoHomeFor } from "../agentproto-home.js"

const NOT_WRITTEN = "is, or contains, something this host keeps to itself: no tool writes there"
const NOT_READ = "holds or contains a secret of this host: no tool reads or copies it"

export class ProtectedPathError extends Error {
  constructor(path: string, why: string = NOT_WRITTEN) {
    super(`"${path}" ${why}`)
    this.name = "ProtectedPathError"
  }
}

/** What authenticates, by its name under a home. Directories count with all below them. */
export const SECRETS = [
  "a2a-tasks",
  "adapter-config", // each session's harness folder: its token file, MCP config and credentials
  "app-serve",
  "approvals/_secrets.json",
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
  "heap-snapshots",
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
  "tunnel-sessions",
  "tunnels.json",
  "worktree-salvage",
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
const WRITABLE_FOLDERS = new Set(["app-data", "app-state", "runs", "worktrees"])

/** The only data folders of an app installed in `apps/`, directly below its own. */
const APP_DATA_FOLDER = /^data(\.(migrated|rolled-back)-.+)?$/

/** The files directly in a home a tool may read: records that hold no secret. */
const READABLE_FILES = new Set(["apps.json", "cron-jobs.json", "policies.json", "routine-jobs.json", "workspaces.json"])

/** The folders of a home a tool may read. None holds a credential of the host. */
const READABLE_FOLDERS = new Set([
  "agents", // the `AGENT.md` of a spawn, when the workspace is the user's home
  "app-data",
  "app-state",
  "apps",
  "branch-gc", // restore logs, which `branch_gc_restore` reads
  "installed-releases",
  "packs",
  "plans",
  "reports",
  "review-packs", // pinned git checkouts the review pack loader reads
  "reviews",
  "roles",
  "runs",
  "scratch",
  "skills",
  "user-skills",
  "workflow-runs",
  "workflows", // the daemon's own catalog root, for `workflow_run_file`
  "worktrees",
])

/** `rest`: the names that lead from a home to what a tool would write. */
function writable(rest: readonly string[], ownLedger: boolean): boolean {
  const [top, , third] = rest
  if (rest.length === 3 && top === "runs" && third === "journal.json") return false
  // Ledgers, at any depth as a state or data root may be nested; the second is where an app without a state dir keeps it.
  const ledger = rest.at(-1) === "events.jsonl"
  if (ledger && top === "app-state" && rest.length >= 3) return ownLedger
  if (ledger && top === "app-data" && rest.length >= 4 && rest.at(-2) === "state") return ownLedger
  // An app installed before it had a data dir keeps its data in its own folder.
  return WRITABLE_FOLDERS.has(top!) || (top === "apps" && third !== undefined && APP_DATA_FOLDER.test(third))
}

/** Whether removing or moving `real` would take a run's journal with it. */
function holdsJournal(real: string, rest: readonly string[]): boolean {
  if (rest[0] !== "runs" || rest.length > 2) return false
  let runs = [real]
  if (rest.length === 1) {
    try {
      runs = readdirSync(real).map(name => join(real, name))
    } catch {
      return false
    }
  }
  return runs.some(run => existsSync(join(run, "journal.json")))
}

/** This daemon's home, and the default one: another daemon's secrets are no less secret. Read at each call. */
const homes = (): string[] => [...new Set([agentprotoHome(), agentprotoHomeFor({}, homedir())])]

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
export function secretPaths(of: readonly string[] = homes()): string[] {
  return of.flatMap(home => [...SECRETS.map(name => join(home, name)), ...found(home, name => READABLE_FILES.has(name))])
}

/** The named secrets and records of the homes. */
export function protectedPaths(of: readonly string[] = homes()): string[] {
  return [...new Set([...secretPaths(of), ...of.flatMap(home => [...RECORDS.map(name => join(home, name)), ...found(home, () => false)])])]
}

/**
 * The protected paths, each also as the system resolves it, with the links
 * followed on the way: what a comparison by name needs.
 */
export function protectedPathSpellings(): string[] {
  const spellings = protectedPaths().flatMap(path => {
    const links: string[] = []
    return [path, resolved(path, links), ...links]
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

/** `path` followed as far as it can be: a link that loops stands for itself. */
function resolved(path: string, followed: string[]): string {
  try {
    return physical(path, followed)
  } catch (err) {
    if (err instanceof ProtectedPathError) return path
    throw err
  }
}

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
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

/** The names that lead from `outer` down to `inner`, when `inner` is at or below it. */
function namesBelow(inner: Map<string, string[]>, outer: Map<string, string[]>): string[] | undefined {
  for (const [identity, names] of outer) {
    const own = inner.get(identity)
    if (own !== undefined && names.every((name, i) => own[i] === name)) return own.slice(names.length)
  }
  return undefined
}

const linkedEntries = (home: string): string[] => {
  try {
    return readdirSync(home, { withFileTypes: true }).filter(entry => entry.isSymbolicLink()).map(entry => entry.name)
  } catch {
    return []
  }
}

/** Whether `at` leads to a home or above one. */
const reachesHome = (at: Map<string, string[]>, of: readonly string[]): boolean => of.some(home => atOrBelow(anchors(physical(home)), at))

/**
 * `target` as the homes' own links name it: once for each link that leads to it
 * or above it. A link that leads to a home or above one is left out, as it would
 * close everything around that home.
 */
function throughLinks(target: Map<string, string[]>, of: readonly string[]): string[][] {
  return of.flatMap(home =>
    linkedEntries(home).flatMap(name => {
      const at = anchors(resolved(join(home, name), []))
      const rest = reachesHome(at, of) ? undefined : namesBelow(target, at)
      return rest === undefined ? [] : [[fold(name), ...rest]]
    }),
  )
}

/** The names that lead to `target` from the innermost home it lies in, if it lies in one. */
function inHome(target: Map<string, string[]>, of: readonly string[]): string[] | undefined {
  let innermost: string[] | undefined
  for (const home of of) {
    const rest = namesBelow(target, anchors(physical(home)))
    if (rest !== undefined && (innermost === undefined || rest.length < innermost.length)) innermost = rest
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
function closedByPlace(real: string, rest: readonly string[], why: string, ownLedger: boolean): boolean {
  if (why === NOT_WRITTEN) return !writable(rest, ownLedger)
  const name = rest[0]!
  if (READABLE_FOLDERS.has(name)) return false
  return rest.length > 1 || isFolder(real) || !READABLE_FILES.has(name)
}

interface Act {
  readonly subtree?: boolean
  readonly ownLedger?: boolean
  /** The path is to be an app's data dir. */
  readonly appData?: boolean
  /** The path is one the daemon makes from its own home. */
  readonly derived?: boolean
}

function refuse(path: string, held: readonly string[], act: Act, why: string, of: readonly string[] = homes()): void {
  // The ledger's own functions act on the ledger itself, never on where a link at its name leads.
  const ownLedger = act.ownLedger === true && !isLink(path)
  // As given, and with `..` applied on the text first: a caller may act on either.
  for (const spelling of new Set([path, resolve(path)])) {
    let real: string
    try {
      real = physical(spelling)
    } catch (err) {
      if (err instanceof ProtectedPathError) throw new ProtectedPathError(path, why)
      throw err
    }
    const target = anchors(real)
    const rest = inHome(target, of)
    // The home itself is judged by what it contains, below.
    for (const view of [...(rest?.length ? [rest] : []), ...throughLinks(target, of)]) {
      if (closedByPlace(real, view, why, ownLedger)) throw new ProtectedPathError(path, why)
      // An app writes all it likes below its data dir: never where runs and ledgers are kept.
      if (act.appData === true && (view[0] === "runs" || view[0] === "app-state")) throw new ProtectedPathError(path, why)
      if (act.subtree === true && why === NOT_WRITTEN && holdsJournal(real, view)) throw new ProtectedPathError(path, why)
    }
    // A folder that holds where a closed entry of a home leads is not taken whole.
    if (act.subtree === true) {
      for (const home of of) {
        for (const name of linkedEntries(home)) {
          const at = resolved(join(home, name), [])
          const led = anchors(at)
          if (!reachesHome(led, of) && atOrBelow(led, target) && closedByPlace(at, [fold(name)], why, false)) throw new ProtectedPathError(path, why)
        }
      }
    }
    for (const one of held) {
      const links: string[] = []
      const guarded = anchors(resolved(one, links))
      const holds = act.subtree === true && [guarded, ...links.map(link => anchors(link, lstatSync))].some(at => atOrBelow(at, target))
      if (atOrBelow(target, guarded) || holds) throw new ProtectedPathError(path, why)
    }
  }
}

/**
 * Throws `ProtectedPathError` when writing at `path` would touch a protected
 * file. `subtree`: the act removes, moves or fills everything below `path`, so a
 * folder that CONTAINS a protected file is refused too, as is one that holds a
 * link the way to such a file goes through. `ownLedger`: the caller is the app
 * ledger itself, at the path it resolved from the app's record. `appData`: the
 * path is to be an app's data dir. `derived`: the daemon made it from its own
 * home; while it is a plain folder nobody named another place, so it is judged
 * against that home only and the default one is not looked into.
 */
export function refuseProtectedPath(path: string, opts: Act = {}): void {
  // Left out, as a daemon with its own home does not read the default one: a default home or user home that is itself a
  // link, and a link of the default home leading into this daemon's `app-data`.
  const derived = opts.derived === true && resolve(path) === resolve(agentprotoHome(), "app-data") && !isLink(path)
  // The default home is spelled, not resolved: only what holds the user's home is, so nothing of either is read.
  const theirs = (): string => agentprotoHomeFor({}, join(resolved(dirname(homedir()), []), basename(homedir())))
  const inDefault = (): boolean => `${fold(resolved(path, []))}/`.startsWith(`${fold(theirs())}/`)
  const of = derived && !inDefault() ? [agentprotoHome()] : homes()
  refuse(path, protectedPaths(of), opts, NOT_WRITTEN, of)
}

/** The same for reading or copying a secret. `subtree`: everything below `path` is read. */
export function refuseSecretRead(path: string, opts: { subtree?: boolean } = {}): void {
  refuse(path, secretPaths(), opts, NOT_READ)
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
