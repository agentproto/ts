/**
 * AIP-53 Relocation — `agentproto app data relocate <appId> [--to <path>]`
 * (and its twin tool `app_data_relocate`), `--rollback`, and the separate
 * `agentproto app data purge <path>`.
 *
 * A relocation is a COPY, never a move: the source stays readable and intact
 * until the operator purges it, so a failed relocation loses nothing. The
 * exact order the spec mandates, and this module implements:
 *
 *   1. refuse a busy app (running service, live run, agent session in flight);
 *   2. take a per-app lock for the whole operation;
 *   3. manifest the source (paths, sizes, SHA-256);
 *   4. copy byte for byte (symlinks as links, an escaping link is blocking;
 *      SQLite `-wal`/`-shm` sidecars travel as ordinary files);
 *   5. verify — re-manifest the target and compare, then re-manifest the
 *      source and compare again; any difference fails and the target is
 *      discarded, nothing switches;
 *   6. switch the record in one atomic write, keeping `previousDataDir`;
 *   7. rename the source `<source>.migrated-<date>` and leave it intact.
 *
 * One invocation moves the data dir and the state dir together (the state
 * side is a no-op when its recorded path already matches the plan); the
 * record switches once. `--rollback` returns to `previousDataDir` only while
 * the target has received no write since the switch, compared against the
 * manifest captured at step 6; otherwise it refuses and names what changed,
 * and only `--rollback --discard-new` abandons the new data.
 *
 * The lock and the switch manifest live next to the registry's `apps.json`
 * (`app-data-relocate.<encoded appId>.lock`, `app-data-relocations.json`), so
 * they survive a daemon restart and a second daemon is refused, not merged.
 */

import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { chmod, copyFile, mkdir, readdir, readlink, realpath, rm, stat, symlink } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { homedir } from "node:os"
import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { protectedRefusal } from "../access/protected-files.js"
import type { AppRegistry, InstalledApp } from "./registry.js"
import { defaultAppStateDir } from "./registry.js"
import {
  appDataPlanDir,
  configuredAppDataDir,
  configuredAppStateRoot,
  defaultAppStateRoot,
  expandAppDataPlanPath,
  isDefaultAppStateRootPlan,
} from "./data-plan.js"
import { appDataDir, dataDirUnderCodeDir } from "./data.js"
import {
  APP_DATA_ROOT_MARKER_FILE,
  appMarkerFileExists,
  findDataRootOf,
  readAppDataMarkerAt,
  readDataRootMarkerAt,
  writeAppDataMarker,
} from "./data-markers.js"
import { checkDataLocation } from "./data-location.js"
import { checkRelocationPaths, type RelocationPathCheck } from "./relocation-path-check.js"
import { clearAppRelocating, markAppRelocating } from "./data-relocating.js"

type McpTextResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean }

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

/** One entry of a dir manifest. Regular files carry size + SHA-256; symlinks
 *  carry their link target; directories only their path. */
export type ManifestEntry =
  | { path: string; type: "dir" }
  | { path: string; type: "file"; size: number; sha256: string }
  | { path: string; type: "symlink"; linkTarget: string }

/** A complete manifest of one directory tree. */
export interface DirManifest {
  root: string
  fileCount: number
  dirCount: number
  totalBytes: number
  entries: ManifestEntry[]
}

/** A symlink that resolves outside the tree being manifested. Blocking by
 *  AIP-53 step 4: a copy that dereferenced it would duplicate data or point
 *  the target outside itself. */
export interface EscapingSymlink {
  path: string
  linkTarget: string
}

export class RelocationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RelocationError"
  }
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function toPosix(p: string): string {
  return p.split(sep).join("/")
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256")
  await new Promise<void>((res, rej) => {
    const stream = createReadStream(path)
    stream.on("data", (chunk: Buffer) => hash.update(chunk))
    stream.on("error", rej)
    stream.on("end", () => res())
  })
  return hash.digest("hex")
}

/** Walk `root` and build its manifest. Symbolic links are read, never
 *  followed; an escaping link is collected in `escaping` instead of being
 *  hashed, so the caller can refuse the whole relocation naming every link. */
export async function manifestDir(root: string): Promise<{ manifest: DirManifest; escaping: EscapingSymlink[] }> {
  const absRoot = resolve(root)
  const entries: ManifestEntry[] = []
  const escaping: EscapingSymlink[] = []
  let fileCount = 0
  let dirCount = 0
  let totalBytes = 0

  const walk = async (dir: string): Promise<void> => {
    const dirents = await readdir(dir, { withFileTypes: true })
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of dirents) {
      const abs = join(dir, dirent.name)
      const rel = toPosix(relative(absRoot, abs))
      const lst = await lstatSafe(abs)
      if (lst === undefined) continue
      if (lst.isSymbolicLink()) {
        const linkTarget = await readlink(abs)
        const lexical = resolve(dirname(abs), linkTarget)
        let resolved = lexical
        try {
          resolved = await realpath(abs)
        } catch {
          // A dangling link stays lexical — still checked for escape below.
        }
        if (!isInside(absRoot, lexical) || !isInside(absRoot, resolved)) {
          escaping.push({ path: rel, linkTarget })
          continue
        }
        entries.push({ path: rel, type: "symlink", linkTarget })
        continue
      }
      if (lst.isDirectory()) {
        entries.push({ path: rel, type: "dir" })
        dirCount++
        await walk(abs)
        continue
      }
      if (!lst.isFile()) {
        throw new RelocationError(
          `cannot relocate: "${abs}" is neither a regular file, a directory nor a symbolic link. ` +
            "Refusing to guess how to copy it.",
        )
      }
      entries.push({ path: rel, type: "file", size: lst.size, sha256: await sha256File(abs) })
      fileCount++
      totalBytes += lst.size
    }
  }

  await walk(absRoot)
  return { manifest: { root: absRoot, fileCount, dirCount, totalBytes, entries }, escaping }
}

async function lstatSafe(path: string): Promise<import("node:fs").Stats | undefined> {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

/** Compare two manifests entry by entry; returns the differing paths in three
 *  buckets. Used both to verify a copy and to check a target for writes since
 *  the switch. */
export function compareManifests(
  expected: DirManifest,
  actual: DirManifest,
): { added: string[]; removed: string[]; changed: string[] } {
  const key = (e: ManifestEntry): string => `${e.path}\u0000${e.type}`
  const signature = (e: ManifestEntry): string => {
    if (e.type === "file") return `file\u0000${e.size}\u0000${e.sha256}`
    if (e.type === "symlink") return `symlink\u0000${e.linkTarget}`
    return "dir"
  }
  const exp = new Map(expected.entries.map(e => [key(e), e]))
  const act = new Map(actual.entries.map(e => [key(e), e]))
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  for (const [k, a] of act) {
    const e = exp.get(k)
    if (e === undefined) {
      added.push(a.path)
      continue
    }
    if (signature(e) !== signature(a)) changed.push(a.path)
  }
  for (const [k, e] of exp) if (!act.has(k)) removed.push(e.path)
  return { added, removed, changed }
}

function manifestsEqual(a: DirManifest, b: DirManifest): boolean {
  const diff = compareManifests(a, b)
  return diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

/** Test seam: a hook invoked after each file/symlink is copied, so a test
 *  can interrupt a copy deterministically (throwing leaves an incomplete
 *  target and never switches the record). Never set in production. */
export interface RelocationHooks {
  afterEntryCopied?: (relPath: string) => void | Promise<void>
}

async function copyTree(srcRoot: string, dstRoot: string, hooks?: RelocationHooks): Promise<void> {
  await mkdir(dstRoot, { recursive: true })
  const walk = async (dir: string): Promise<void> => {
    const dirents = await readdir(dir, { withFileTypes: true })
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of dirents) {
      const src = join(dir, dirent.name)
      const rel = relative(srcRoot, src)
      const dst = join(dstRoot, rel)
      const lst = lstatSync(src)
      if (lst.isSymbolicLink()) {
        const target = await readlink(src)
        await symlink(target, dst)
        await hooks?.afterEntryCopied?.(toPosix(rel))
        continue
      }
      if (lst.isDirectory()) {
        await mkdir(dst, { recursive: true })
        await walk(src)
        continue
      }
      await copyFile(src, dst)
      // Preserve the mode (an executable data file stays executable). A
      // failure to chmod is benign on filesystems without POSIX modes.
      try {
        await chmod(dst, lst.mode)
      } catch {
        // best effort
      }
      await hooks?.afterEntryCopied?.(toPosix(rel))
    }
  }
  await walk(srcRoot)
}

/** Whether `dir` exists and is an empty directory (the only pre-existing
 *  target a relocation accepts). */
async function targetIsUsable(dir: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const st = await stat(dir)
    if (!st.isDirectory()) return { ok: false, reason: `"${dir}" exists and is not a directory.` }
    const entries = await readdir(dir)
    if (entries.length > 0) {
      return {
        ok: false,
        reason:
          `"${dir}" already exists and is not empty. A relocation only lands on a fresh or empty ` +
          "directory; move that data aside first (or purge a retired copy).",
      }
    }
    return { ok: true }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true }
    return {
      ok: false,
      reason: `cannot inspect "${dir}": ${err instanceof Error ? err.message : String(err)}.`,
    }
  }
}

// ---------------------------------------------------------------------------
// Lock + journal (next to apps.json)
// ---------------------------------------------------------------------------

function lockDirOf(appRegistry: AppRegistry): string | undefined {
  const persistPath = appRegistry.persistPath()
  return persistPath === undefined ? undefined : dirname(persistPath)
}

function lockPathFor(appRegistry: AppRegistry, appId: string): string | undefined {
  const dir = lockDirOf(appRegistry)
  return dir === undefined ? undefined : join(dir, `app-data-relocate.${encodeURIComponent(appId)}.lock`)
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

interface RelocationLock {
  path: string
  release: () => void
}

/** Take the per-app relocation lock. A second relocation on the same app — or
 *  a second daemon — finds the file and is refused; a lock whose recorded pid
 *  is gone is stale and taken over once. */
export function acquireRelocationLock(appRegistry: AppRegistry, appId: string): RelocationLock {
  const path = lockPathFor(appRegistry, appId)
  if (path === undefined) {
    throw new RelocationError(
      "this registry does not persist, so a relocation lock cannot be taken next to apps.json.",
    )
  }
  mkdirSync(dirname(path), { recursive: true })
  const payload = JSON.stringify({ appId, pid: process.pid, startedAt: new Date().toISOString() })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, payload, { encoding: "utf8", flag: "wx" })
      return { path, release: () => { try { rmSync(path, { force: true }) } catch { /* ignore */ } } }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
      let holderPid: number | undefined
      try {
        holderPid = (JSON.parse(readFileSync(path, "utf8")) as { pid?: number }).pid
      } catch {
        holderPid = undefined
      }
      if (holderPid !== undefined && pidAlive(holderPid)) {
        throw new RelocationError(
          `another relocation of app "${appId}" is already running (lock "${path}", pid ${holderPid}). ` +
            "A second relocation, or a second daemon, is refused rather than merged.",
        )
      }
      // Stale lock (the holder is gone): take it over once.
      try { rmSync(path, { force: true }) } catch { /* ignore */ }
    }
  }
  throw new RelocationError(`could not take the relocation lock "${path}".`)
}

interface RelocationJournalEntry {
  appId: string
  fromDataDir: string
  toDataDir: string
  retiredDataDir?: string
  targetManifest: DirManifest
  fromDataRootId?: string
  toDataRootId?: string
  fromStateDir?: string
  toStateDir?: string
  retiredStateDir?: string
  targetStateManifest?: DirManifest
  fromStateRootId?: string
  toStateRootId?: string
  switchedAt: string
}

interface RelocationJournal {
  version: 1
  relocations: Record<string, RelocationJournalEntry>
}

function journalPath(appRegistry: AppRegistry): string | undefined {
  const dir = lockDirOf(appRegistry)
  return dir === undefined ? undefined : join(dir, "app-data-relocations.json")
}

function readJournal(appRegistry: AppRegistry): RelocationJournal {
  const path = journalPath(appRegistry)
  if (path === undefined || !existsSync(path)) return { version: 1, relocations: {} }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RelocationJournal>
    if (parsed.version !== 1 || typeof parsed.relocations !== "object" || parsed.relocations === null) {
      return { version: 1, relocations: {} }
    }
    return { version: 1, relocations: parsed.relocations as Record<string, RelocationJournalEntry> }
  } catch {
    return { version: 1, relocations: {} }
  }
}

function writeJournal(appRegistry: AppRegistry, journal: RelocationJournal): void {
  const path = journalPath(appRegistry)
  if (path === undefined) return
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(journal, null, 2) + "\n", "utf8")
  renameSync(tmp, path)
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

export interface ResolveRelocationTargetInput {
  app: InstalledApp
  /** `--to`: the app's new data directory itself. `~` is expanded; a plain
   *  relative path resolves against the daemon's cwd — the CLI resolves it
   *  against the operator's cwd first and sends an absolute path. */
  to?: string
}

/** Resolve the relocation target: `--to` when given, else the location the
 *  configuration names for the app (`apps.dataDirs.<appId>`, else
 *  `<data root>/<encoded id>`). */
export function resolveRelocationTarget(input: ResolveRelocationTargetInput): string {
  if (input.to !== undefined && input.to.trim() !== "") {
    // Only a `~` path is home-relative; a plain relative path is cwd-relative
    // (the operator typed it in a shell), unlike the config keys.
    const expanded = input.to.startsWith("~") ? expandAppDataPlanPath(input.to) : input.to
    return isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded)
  }
  return configuredAppDataDir(input.app.appId) ?? appDataPlanDir(input.app.appId)
}

/** The state dir the plan resolves for an app, mirroring the registry's own
 *  `defaultAppStateDir` assignment. */
function plannedStateDir(appId: string): string {
  const root = configuredAppStateRoot() ?? defaultAppStateRoot()
  return defaultAppStateDir(root, appId)
}

// ---------------------------------------------------------------------------
// Relocation
// ---------------------------------------------------------------------------

/** Liveness the relocation refuses on — injected so the daemon wires the real
 *  service store / run registry / sessions, and a test its own fakes. */
export interface RelocationLiveness {
  hasLiveService?: (appId: string) => boolean
  hasLiveRun?: (appId: string) => boolean
  hasLiveSession?: (appId: string) => boolean
}

export interface RelocationDeps {
  appRegistry: AppRegistry
  liveness?: RelocationLiveness
  hooks?: RelocationHooks
}

export interface RelocateInput {
  appId: string
  to?: string
}

export interface RelocateReport {
  appId: string
  dataDir: string
  previousDataDir: string
  retiredDataDir?: string
  stateDir?: string
  previousStateDir?: string
  retiredStateDir?: string
  fileCount: number
  totalBytes: number
  symlinkCount: number
  /** Dirs still served by the legacy code-root fallback, reported so the
   *  operator knows what stays behind; included in the copy only when they
   *  are declared in the app's DATA.md dictionary. */
  legacyFallbackDirs: string[]
  /** Read-only check of path values in the copied JSON files: `../` paths that
   *  no longer resolve and absolute paths into the old dir. Never rewrites,
   *  never blocks; `cut` says when it stopped early. */
  pathCheck: RelocationPathCheck
  /** Set when the record switched but a follow-up step (the source rename)
   *  failed; the relocation itself succeeded. */
  warning?: string
}

export type RelocateResult =
  | { ok: true; report: RelocateReport }
  | { ok: false; error: string; targetPartial?: boolean }

function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-").replace("Z", "")
}

function uniqueRetiredPath(source: string, date: Date): string {
  const base = `${source}.migrated-${stamp(date)}`
  if (!existsSync(base)) return base
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`
    if (!existsSync(candidate)) return candidate
  }
  throw new RelocationError(`could not find a free retired name for "${source}".`)
}

function anyLive(liveness: RelocationLiveness | undefined, check: keyof RelocationLiveness, appId: string): boolean {
  return liveness?.[check]?.(appId) === true
}

export async function relocateAppData(deps: RelocationDeps, input: RelocateInput): Promise<RelocateResult> {
  const { appRegistry } = deps
  const app = appRegistry.getApp(input.appId)
  if (app === undefined) return { ok: false, error: `no installed app "${input.appId}".` }
  if (appRegistry.persistPath() === undefined) {
    return {
      ok: false,
      error:
        "the registry does not persist, so a relocation cannot record its lock or its switch manifest next to apps.json.",
    }
  }

  // 1. Refuse a busy app before touching anything.
  if (anyLive(deps.liveness, "hasLiveService", app.appId)) {
    return { ok: false, error: `app "${app.appId}" has a running service; stop it before relocating.` }
  }
  if (anyLive(deps.liveness, "hasLiveRun", app.appId)) {
    return { ok: false, error: `app "${app.appId}" has a live run; stop it before relocating.` }
  }
  if (anyLive(deps.liveness, "hasLiveSession", app.appId)) {
    return { ok: false, error: `app "${app.appId}" has an agent session in flight; stop it before relocating.` }
  }

  const fromDataDir = resolve(appDataDir(app))
  const target = resolveRelocationTarget({ app, ...(input.to !== undefined ? { to: input.to } : {}) })
  if (target === fromDataDir) {
    return { ok: false, error: `app "${app.appId}"'s data dir already is "${target}"; nothing to relocate.` }
  }
  if (isInside(target, fromDataDir) || isInside(fromDataDir, target)) {
    return {
      ok: false,
      error:
        `the target "${target}" and the source "${fromDataDir}" overlap (one is inside the other); ` +
        "a relocation cannot copy a tree into itself.",
    }
  }
  // Before anything is copied or renamed: what is moved away, and where the state goes.
  const moved = protectedRefusal(fromDataDir, app.stateDir, app.stateDir === undefined ? undefined : plannedStateDir(app.appId))
  if (moved !== undefined) return { ok: false, error: moved }
  const dataLocation = await checkDataLocation(target, { appDir: app.dir })
  if (!dataLocation.ok) return { ok: false, error: dataLocation.message }
  const targetRoot = findDataRootOf(target)
  if (targetRoot === undefined) {
    return {
      ok: false,
      error:
        `the target "${target}" has no initialized data root (no ${APP_DATA_ROOT_MARKER_FILE} on it or any ancestor). ` +
        "Initialize the root first with 'agentproto app data init-root <path>', then relocate.",
    }
  }

  const usable = await targetIsUsable(target)
  if (!usable.ok) return { ok: false, error: usable.reason }

  const sourceExists = existsSync(fromDataDir)
  if (!sourceExists) return { ok: false, error: `the source data dir "${fromDataDir}" does not exist.` }

  let lock: RelocationLock
  try {
    lock = acquireRelocationLock(appRegistry, app.appId)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  markAppRelocating(app.appId)
  const date = new Date()
  const journal = readJournal(appRegistry)
  try {
    // 3. Manifest the source.
    const { manifest: sourceManifest, escaping } = await manifestDir(fromDataDir)
    if (escaping.length > 0) {
      const listed = escaping.map(l => `  ${l.path} -> ${l.linkTarget}`).join("\n")
      return {
        ok: false,
        error:
          `the source contains symbolic link(s) that resolve outside it, which a relocation may not copy:\n${listed}\n` +
          "Resolve or remove them, then retry.",
      }
    }

    // 4. Copy — never move.
    try {
      await copyTree(fromDataDir, target, deps.hooks)
    } catch (err) {
      return {
        ok: false,
        targetPartial: true,
        error:
          `copy to "${target}" failed: ${err instanceof Error ? err.message : String(err)}. ` +
          "The record is unchanged; the partial target was left in place for inspection.",
      }
    }

    // 5. Verify the target, then re-check the source. Either mismatch discards
    //    the target and switches nothing.
    const targetScan = await manifestDir(target)
    if (targetScan.escaping.length > 0) {
      await rm(target, { recursive: true, force: true })
      return { ok: false, error: "the copy produced a symbolic link escaping the target; the target was discarded." }
    }
    if (!manifestsEqual(sourceManifest, targetScan.manifest)) {
      await rm(target, { recursive: true, force: true })
      return {
        ok: false,
        error:
          `the copy at "${target}" does not match the source manifest; the target was discarded and nothing switched.`,
      }
    }
    const rescan = await manifestDir(fromDataDir)
    if (!manifestsEqual(sourceManifest, rescan.manifest)) {
      const diff = compareManifests(sourceManifest, rescan.manifest)
      const changed = [...diff.added, ...diff.changed, ...diff.removed]
      await rm(target, { recursive: true, force: true })
      return {
        ok: false,
        error:
          "the source changed during the copy " +
          `(${changed.length > 0 ? changed.slice(0, 20).join(", ") : "manifest differs"}); ` +
          "the target was discarded and nothing switched.",
      }
    }

    // The copy carries the source's app marker (if any) with the OLD root id;
    // rewrite it under the target's root so the availability guard accepts the
    // relocated dir (AIP-53: "the app marker written there, the record marked
    // initialized under the target's root").
    writeAppDataMarker(target, app.appId, targetRoot.marker.id)
    // The rollback baseline is the target AS SWITCHED — i.e. after the marker
    // rewrite above — so a later write to the marker itself still counts.
    const targetAtSwitch = (await manifestDir(target)).manifest

    // Read-only path check on the verified copy. It cannot fail the move:
    // the function never throws, and a cut or error is reported in `cut`.
    const pathCheck = await checkRelocationPaths(fromDataDir, target)

    // State side: move the state dir too when its recorded path differs from
    // what the plan resolves. The state dir carries no marker, so only the
    // root identity is recorded. Every failure past this point discards the
    // (already verified) data target: nothing has switched yet.
    const failState = async (error: string): Promise<RelocateResult> => {
      await rm(target, { recursive: true, force: true }).catch(() => undefined)
      return { ok: false, error }
    }
    let toStateDir: string | undefined
    let fromStateDir: string | undefined
    let retiredStateDir: string | undefined
    let targetStateManifest: DirManifest | undefined
    let toStateRootId: string | undefined
    if (app.stateDir !== undefined) {
      const planned = plannedStateDir(app.appId)
      if (resolve(app.stateDir) !== planned) {
        fromStateDir = resolve(app.stateDir)
        toStateDir = planned
        const stateUsable = await targetIsUsable(toStateDir)
        if (!stateUsable.ok) return failState(`state target: ${stateUsable.reason}`)
        const stateRoot = findDataRootOf(toStateDir)
        if (stateRoot !== undefined) {
          toStateRootId = stateRoot.marker.id
        } else if (!isDefaultAppStateRootPlan()) {
          return failState(
            `the state target "${toStateDir}" has no initialized root; initialize it or point apps.stateRoot at a marked root.`,
          )
        }
        if (existsSync(fromStateDir)) {
          const { manifest: stateManifest, escaping: stateEscaping } = await manifestDir(fromStateDir)
          if (stateEscaping.length > 0) {
            return failState("the state dir contains a symbolic link that resolves outside it.")
          }
          try {
            await copyTree(fromStateDir, toStateDir, deps.hooks)
          } catch (err) {
            return failState(`state copy failed: ${err instanceof Error ? err.message : String(err)}.`)
          }
          const stateScan = await manifestDir(toStateDir)
          if (!manifestsEqual(stateManifest, stateScan.manifest)) {
            await rm(toStateDir, { recursive: true, force: true })
            return failState("the state copy does not match the source manifest; discarded, nothing switched.")
          }
          const stateRescan = await manifestDir(fromStateDir)
          if (!manifestsEqual(stateManifest, stateRescan.manifest)) {
            await rm(toStateDir, { recursive: true, force: true })
            return failState("the state source changed during the copy; discarded, nothing switched.")
          }
          targetStateManifest = stateManifest
        }
      }
    }

    // 6. Switch the record in one atomic write, keeping the rollback anchors.
    //    The journal entry is written FIRST so a crash in the switch window
    //    still leaves the rollback anchor reachable; it is removed again if
    //    the switch itself cannot be applied.
    const retiredDataDir = uniqueRetiredPath(fromDataDir, date)
    const entry: RelocationJournalEntry = {
      appId: app.appId,
      fromDataDir,
      toDataDir: target,
      retiredDataDir,
      targetManifest: targetAtSwitch,
      ...(app.dataRootId !== undefined ? { fromDataRootId: app.dataRootId } : {}),
      toDataRootId: targetRoot.marker.id,
      ...(fromStateDir !== undefined ? { fromStateDir } : {}),
      ...(toStateDir !== undefined ? { toStateDir } : {}),
      ...(targetStateManifest !== undefined ? { targetStateManifest } : {}),
      ...(app.stateRootId !== undefined ? { fromStateRootId: app.stateRootId } : {}),
      ...(toStateRootId !== undefined ? { toStateRootId } : {}),
      switchedAt: new Date().toISOString(),
    }
    journal.relocations[app.appId] = entry
    writeJournal(appRegistry, journal)
    const switched = appRegistry.applyDataRelocation(app.appId, {
      dataDir: target,
      previousDataDir: fromDataDir,
      dataRootId: targetRoot.marker.id,
      ...(toStateDir !== undefined ? { stateDir: toStateDir } : {}),
      ...(fromStateDir !== undefined ? { previousStateDir: fromStateDir } : {}),
      ...(toStateRootId !== undefined ? { stateRootId: toStateRootId } : {}),
    })
    if (switched === undefined) {
      // The record vanished between the busy check and the switch (an
      // uninstall raced us). Nothing is renamed; drop the intent journal.
      delete journal.relocations[app.appId]
      writeJournal(appRegistry, journal)
      return {
        ok: false,
        error:
          `app "${app.appId}" is no longer installed; the record was not switched and the source is untouched.`,
      }
    }

    // 7. Retire the source, do not delete it. A failed rename leaves the
    //    verified copy live and the source in place: report success plus the
    //    warning rather than calling a switched relocation a failure.
    let warning: string | undefined
    try {
      renameSync(fromDataDir, retiredDataDir)
      journal.relocations[app.appId]!.retiredDataDir = retiredDataDir
    } catch (err) {
      journal.relocations[app.appId]!.retiredDataDir = undefined
      writeJournal(appRegistry, journal)
      warning =
        `the record switched to "${target}", but renaming the source to "${retiredDataDir}" failed: ` +
        `${err instanceof Error ? err.message : String(err)}. The source is still at "${fromDataDir}".`
    }
    if (fromStateDir !== undefined && existsSync(fromStateDir)) {
      try {
        retiredStateDir = uniqueRetiredPath(fromStateDir, date)
        renameSync(fromStateDir, retiredStateDir)
        journal.relocations[app.appId]!.retiredStateDir = retiredStateDir
      } catch {
        retiredStateDir = undefined
      }
    }
    writeJournal(appRegistry, journal)

    return {
      ok: true,
      report: {
        appId: app.appId,
        dataDir: target,
        previousDataDir: fromDataDir,
        ...(retiredDataDir !== undefined ? { retiredDataDir } : {}),
        ...(toStateDir !== undefined ? { stateDir: toStateDir } : {}),
        ...(fromStateDir !== undefined ? { previousStateDir: fromStateDir } : {}),
        ...(retiredStateDir !== undefined ? { retiredStateDir } : {}),
        fileCount: sourceManifest.fileCount,
        totalBytes: sourceManifest.totalBytes,
        symlinkCount: sourceManifest.entries.filter(e => e.type === "symlink").length,
        legacyFallbackDirs: legacyFallbackDirs(app, fromDataDir),
        pathCheck,
        ...(warning !== undefined ? { warning } : {}),
      },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearAppRelocating(app.appId)
    lock.release()
  }
}

/** Dirs still served by the legacy code-root fallback: when the data dir sits
 *  under the app's code dir, `locateAppDataPath` also resolves app-relative
 *  paths under that code dir (rule 3). Report the top-level dirs the app's
 *  DATA.md dictionary declares there — but never the source itself. */
function legacyFallbackDirs(app: InstalledApp, source: string): string[] {
  if (!dataDirUnderCodeDir(app)) return []
  const dictionary = readDictionaryEntryPaths(app.dir)
  if (dictionary.length === 0) return []
  const out: string[] = []
  for (const entry of dictionary) {
    const top = entry.replace(/\/+$/, "").split("/")[0]
    if (top === undefined || top === "" || top === ".") continue
    const abs = resolve(app.dir, top)
    if (abs === source) continue
    try {
      if (statSync(abs).isDirectory() && !out.includes(top)) out.push(top)
    } catch {
      // absent: nothing is served there
    }
  }
  return out
}

/** Read the `entries[].path` list from `<appDir>/.agentproto/DATA.md`'s YAML
 *  frontmatter, when the app ships a dictionary (AIP-53 data dictionary). A
 *  missing or malformed file is an empty list — reporting is best effort. */
function readDictionaryEntryPaths(appDir: string): string[] {
  const path = join(appDir, ".agentproto", "DATA.md")
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return []
  }
  const match = /^---\n([\s\S]*?)\n---/.exec(raw)
  if (match === null) return []
  const body = match[1] ?? ""
  const paths: string[] = []
  for (const line of body.split("\n")) {
    const m = /^\s*-\s*\{?\s*path:\s*["']?([^"',}\s]+)["']?/.exec(line)
    if (m?.[1] !== undefined) paths.push(m[1])
  }
  return paths
}

// ---------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------

export interface RollbackInput {
  appId: string
  discardNew?: boolean
}

export type RollbackResult =
  | { ok: true; appId: string; dataDir: string; displacedDataDir: string; discarded: boolean }
  | { ok: false; error: string; added?: string[]; changed?: string[]; removed?: string[] }

export async function rollbackAppData(deps: RelocationDeps, input: RollbackInput): Promise<RollbackResult> {
  const { appRegistry } = deps
  const app = appRegistry.getApp(input.appId)
  if (app === undefined) return { ok: false, error: `no installed app "${input.appId}".` }
  const journal = readJournal(appRegistry)
  const entry = journal.relocations[input.appId]
  if (entry === undefined || app.previousDataDir === undefined) {
    return { ok: false, error: `app "${input.appId}" has no recorded relocation to roll back.` }
  }
  if (resolve(appDataDir(app)) !== entry.toDataDir) {
    return {
      ok: false,
      error:
        `app "${input.appId}"'s data dir ("${appDataDir(app)}") is not the relocation target recorded ` +
        `("${entry.toDataDir}"); refusing to roll back a record that moved on.`,
    }
  }

  const moved = protectedRefusal(
    entry.fromDataDir,
    entry.toDataDir,
    entry.retiredDataDir,
    entry.fromStateDir,
    entry.toStateDir,
    entry.retiredStateDir,
  )
  if (moved !== undefined) return { ok: false, error: moved }

  let lock: RelocationLock
  try {
    lock = acquireRelocationLock(appRegistry, app.appId)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  markAppRelocating(app.appId)
  try {
    // Compare the live target with the manifest captured at the switch: any
    // added, changed or removed path is a write since then. The state side is
    // checked symmetrically when the relocation moved it.
    let diff = { added: [] as string[], removed: [] as string[], changed: [] as string[] }
    if (existsSync(entry.toDataDir)) {
      const scan = await manifestDir(entry.toDataDir)
      diff = compareManifests(entry.targetManifest, scan.manifest)
    } else {
      diff = { added: [], removed: entry.targetManifest.entries.map(e => e.path), changed: [] }
    }
    if (entry.toStateDir !== undefined && entry.targetStateManifest !== undefined) {
      const stateDiff =
        existsSync(entry.toStateDir)
          ? compareManifests(entry.targetStateManifest, (await manifestDir(entry.toStateDir)).manifest)
          : { added: [], removed: entry.targetStateManifest.entries.map(e => e.path), changed: [] }
      const prefix = (paths: string[]) => paths.map(path => `state:${path}`)
      diff = {
        added: [...diff.added, ...prefix(stateDiff.added)],
        removed: [...diff.removed, ...prefix(stateDiff.removed)],
        changed: [...diff.changed, ...prefix(stateDiff.changed)],
      }
    }
    const dirty = diff.added.length > 0 || diff.changed.length > 0 || diff.removed.length > 0
    if (dirty && input.discardNew !== true) {
      return {
        ok: false,
        error:
          `the target "${entry.toDataDir}" received writes since the switch; refusing to roll back. ` +
          "Re-run with discardNew to abandon them knowingly.",
        added: diff.added,
        changed: diff.changed,
        removed: diff.removed,
      }
    }

    // Switch the record back, restoring the source's root identities.
    appRegistry.revertDataRelocation(app.appId, {
      dataRootId: entry.fromDataRootId ?? null,
      stateRootId: entry.fromStateRootId ?? null,
    })

    // Put the retired source back at its recorded path when it was renamed.
    if (entry.retiredDataDir !== undefined && existsSync(entry.retiredDataDir) && !existsSync(entry.fromDataDir)) {
      renameSync(entry.retiredDataDir, entry.fromDataDir)
    }
    if (entry.retiredStateDir !== undefined && entry.fromStateDir !== undefined && existsSync(entry.retiredStateDir) && !existsSync(entry.fromStateDir)) {
      renameSync(entry.retiredStateDir, entry.fromStateDir)
    }

    // Move the now-abandoned target aside rather than deleting it: purge is
    // the only verb in this plane that deletes data.
    const displaced = `${entry.toDataDir}.rolled-back-${stamp(new Date())}`
    try {
      if (existsSync(entry.toDataDir)) renameSync(entry.toDataDir, displaced)
    } catch {
      // Leaving the target in place is safe; the record already points back.
    }
    if (entry.toStateDir !== undefined && entry.toStateDir !== entry.toDataDir && existsSync(entry.toStateDir)) {
      try { renameSync(entry.toStateDir, `${entry.toStateDir}.rolled-back-${stamp(new Date())}`) } catch { /* safe */ }
    }

    delete journal.relocations[app.appId]
    writeJournal(appRegistry, journal)

    return { ok: true, appId: app.appId, dataDir: entry.fromDataDir, displacedDataDir: displaced, discarded: dirty }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearAppRelocating(app.appId)
    lock.release()
  }
}

// ---------------------------------------------------------------------------
// Purge
// ---------------------------------------------------------------------------

export interface PurgeDeps extends RelocationDeps {
  /** A10 backup gate. The reference implementation refuses while a configured
   *  backup of the data root is stale. No `apps.backup` exists on main yet, so
   *  the default gate refuses when a backup IS configured (unverifiable) and
   *  otherwise defers to the explicit operator confirmation. */
  backupGate?: (dir: string) => Promise<{ ok: true } | { ok: false; reason: string }>
}

export interface PurgeInput {
  path: string
  /** Explicit operator confirmation — purge is the only deleting verb here. */
  confirm?: boolean
}

export type PurgeResult =
  | { ok: true; path: string; deleted: boolean }
  | { ok: false; error: string }

function backupRootConfigured(): boolean {
  const raw = process.env["AGENTPROTO_APPS_BACKUP"]
  return raw !== undefined && raw.trim() !== ""
}

export async function purgeAppData(deps: PurgeDeps, input: PurgeInput): Promise<PurgeResult> {
  const { appRegistry } = deps
  const expanded = input.path.startsWith("~") ? expandAppDataPlanPath(input.path) : input.path
  const target = resolve(expanded)
  if (!existsSync(target)) {
    return { ok: true, path: target, deleted: false }
  }

  // Sanity: never the filesystem root or the operator's home.
  if (target === "/" || target === homedir() || dirname(target) === target) {
    return { ok: false, error: `refusing to purge "${target}": it is a filesystem root or the home directory.` }
  }
  const held = protectedRefusal(target)
  if (held !== undefined) return { ok: false, error: held }
  // Never delete a data or state ROOT (its marker, and every app under it).
  if (readDataRootMarkerAt(target) !== undefined) {
    return {
      ok: false,
      error: `"${target}" carries a data-root marker; purge refuses a root, only a retired app dir is deletable.`,
    }
  }
  // Never delete an installed app's ACTIVE data or state dir, nor an ancestor
  // of one (a root, the home folder, a configured parent).
  for (const app of appRegistry.listApps()) {
    const active = resolve(appDataDir(app))
    if (active === target) {
      return {
        ok: false,
        error: `"${target}" is the active data dir of installed app "${app.appId}"; purge only removes retired dirs.`,
      }
    }
    if (app.stateDir !== undefined && resolve(app.stateDir) === target) {
      return {
        ok: false,
        error: `"${target}" is the active state dir of installed app "${app.appId}"; purge only removes retired dirs.`,
      }
    }
    if (isInside(target, active)) {
      return {
        ok: false,
        error: `"${target}" contains installed app "${app.appId}"'s data dir; purge only removes a retired dir.`,
      }
    }
  }

  // A busy app may still be reading the retired dir; refuse. The owner lookup
  // covers both the retired data and the retired state dir.
  const journal = readJournal(appRegistry)
  const owner = Object.values(journal.relocations).find(
    e =>
      (e.retiredDataDir !== undefined && resolve(e.retiredDataDir) === target) ||
      (e.retiredStateDir !== undefined && resolve(e.retiredStateDir) === target),
  )

  // Only a RETIRED dir is deletable: a journal-registered retired dir, a name
  // carrying the retirement stamp, or a data dir an uninstall left behind (an
  // app marker naming an app that is no longer installed, under an initialized
  // root). Anything else is refused before the confirmation prompt.
  const retiredName = /\.(?:migrated|rolled-back)-[0-9A-Za-z-]+$/.test(basename(target))
  const leftover = (() => {
    const marker = appMarkerFileExists(target) ? readAppDataMarkerAt(target) : undefined
    if (marker === undefined) return false
    if (appRegistry.getApp(marker.appId) !== undefined) return false
    return findDataRootOf(dirname(target)) !== undefined
  })()
  if (owner === undefined && !retiredName && !leftover) {
    return {
      ok: false,
      error:
        `"${target}" is not a retired app data dir: purge only deletes a '<name>.migrated-<date>' / ` +
        "'<name>.rolled-back-<date>' dir, a dir recorded as retired by a relocation, or an uninstall " +
        "leftover (an app marker for an app that is no longer installed, under an initialized root).",
    }
  }
  if (owner !== undefined) {
    if (anyLive(deps.liveness, "hasLiveService", owner.appId) || anyLive(deps.liveness, "hasLiveRun", owner.appId) || anyLive(deps.liveness, "hasLiveSession", owner.appId)) {
      return { ok: false, error: `app "${owner.appId}" is busy; stop it before purging its retired data.` }
    }
  }

  // A10: refuse while a configured backup of the data root is stale.
  if (deps.backupGate !== undefined) {
    const gate = await deps.backupGate(target)
    if (!gate.ok) return { ok: false, error: `backup is not up to date: ${gate.reason}` }
  } else if (backupRootConfigured()) {
    return {
      ok: false,
      error:
        "a backup root is configured (AGENTPROTO_APPS_BACKUP) but its freshness cannot be verified " +
        "(A10 is not implemented on this host yet). Nothing was deleted.",
    }
  }

  if (input.confirm !== true) {
    return {
      ok: false,
      error:
        `purging "${target}" deletes data permanently. Re-run with explicit confirmation (confirm: true / --yes).`,
    }
  }

  rmSync(target, { recursive: true, force: true })
  if (owner !== undefined) {
    delete journal.relocations[owner.appId]
    writeJournal(appRegistry, journal)
  }
  return { ok: true, path: target, deleted: true }
}

// ---------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------

export interface RegisterAppDataRelocateToolsOptions {
  appRegistry: AppRegistry
  liveness?: RelocationLiveness
  /**
   * Dirs still served by the legacy code-root fallback (rule 3) that are NOT
   * part of the recorded source tree. Reserved for the dictionary-aware
   * extension; currently reported by the relocation itself.
   */
  backupGate?: PurgeDeps["backupGate"]
}

function textResult(body: unknown): McpTextResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }] }
}

function errorResult(text: string): McpTextResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: text }) }], isError: true }
}

export function registerAppDataRelocateTools(server: McpServer, opts: RegisterAppDataRelocateToolsOptions): void {
  const deps: RelocationDeps = {
    appRegistry: opts.appRegistry,
    ...(opts.liveness !== undefined ? { liveness: opts.liveness } : {}),
  }

  server.tool(
    "app_data_relocate",
    "Relocate an installed app's durable data dir (AIP-53 Relocation): copy, " +
      "never move. Refuses a busy app (service, live run, agent session), takes a per-app lock, " +
      "manifests the source (paths, sizes, SHA-256), copies (symlinks as links; an escaping link is " +
      "blocking; SQLite -wal/-shm travel as files), verifies the target and re-checks the source, then " +
      "switches the record in ONE atomic write keeping `previousDataDir` and renames the source " +
      "`<source>.migrated-<date>`, left intact. The state dir moves with it when its recorded path " +
      "differs from the plan. Without `to`, the target is the configuration-named location " +
      "(`apps.dataDirs.<appId>`, else `<root>/<encoded id>`); `to` names the app's new data dir itself, " +
      "whose root (nearest marker-bearing ancestor) must already be initialized. Before the switch, a " +
      "read-only `pathCheck` lists path values in the copied JSON files that stop resolving (`../` paths, " +
      "absolute paths into the old dir): it rewrites nothing, never blocks, and says in `cut` when it stopped early. Pass `rollback: true` " +
      "to switch back — refused once the target has received a write since the switch (naming the " +
      "added/changed files) unless `discardNew: true` abandons them.",
    {
      appId: z.string(),
      to: z.string().optional().describe("The app's new data directory itself. Omit to use the configured location."),
      rollback: z.boolean().optional().describe("Switch the record back to previousDataDir."),
      discardNew: z.boolean().optional().describe("With rollback, abandon writes made to the target since the switch."),
    },
    async input => {
      if (input.rollback === true) {
        const result = await rollbackAppData(deps, {
          appId: input.appId,
          ...(input.discardNew !== undefined ? { discardNew: input.discardNew } : {}),
        })
        return result.ok
          ? textResult({ ok: true, appId: result.appId, dataDir: result.dataDir, displacedDataDir: result.displacedDataDir, discarded: result.discarded })
          : errorResult(result.error)
      }
      if (input.discardNew === true) return errorResult("discardNew only applies with rollback: true.")
      const result = await relocateAppData(deps, {
        appId: input.appId,
        ...(input.to !== undefined ? { to: input.to } : {}),
      })
      if (!result.ok) return errorResult(result.targetPartial === true ? `${result.error} (targetPartial: true)` : result.error)
      return textResult({ ok: true, ...result.report })
    },
  )

  server.tool(
    "app_data_purge",
    "Delete a RETIRED app data directory (AIP-53 Purge): a renamed " +
      "`<source>.migrated-<date>`, or a data dir an uninstall left behind. Purge is the only verb in " +
      "this plane that deletes data. It refuses the active data or state dir of an installed app and a " +
      "busy app, and requires explicit confirmation (`confirm: true`). When a backup root is configured " +
      "its freshness is checked (A10); if that cannot be verified nothing is deleted.",
    {
      path: z.string().describe("Absolute (or ~-relative) path of the retired dir to delete."),
      confirm: z.boolean().optional().describe("Explicit operator confirmation. Required."),
    },
    async input => {
      const result = await purgeAppData(
        { appRegistry: opts.appRegistry, ...(opts.backupGate !== undefined ? { backupGate: opts.backupGate } : {}) },
        { path: input.path, ...(input.confirm !== undefined ? { confirm: input.confirm } : {}) },
      )
      return result.ok ? textResult(result) : errorResult(result.error)
    },
  )
}

