import { realpathSync } from "node:fs"
import { mkdir, stat, writeFile } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { isCatalogUpdate, type AppCatalogEntry } from "../catalog.js"
import { appHoldingFolder, inspectLeftoverFolder } from "./folder-holder.js"
import type { AppSource, InstalledApp } from "../registry.js"
import type { LinkRouteNote } from "./owner-opens.js"

/**
 * Install or update an app on the host's own initiative, without taking over
 * an app the user installed from their own folder. `decideProvision` is the
 * pure table; `provisionApp` gathers the facts, asks the checks, and calls the
 * install functions it is given (no install logic is copied here).
 */

/** What is asked for: a folder, or a catalog entry (the one of `catalogUrl` first). */
export type ProvisionRequest =
  | { readonly dir: string; readonly appId?: string }
  | { readonly appId: string; readonly catalogUrl?: string }

/** A catalog entry that can be provisioned, with the catalog it comes from. */
export interface ProvisionCatalogOffer {
  readonly entry: AppCatalogEntry
  readonly catalogUrl: string
  /** Read from a copy kept on disk, because the catalog could not be reached. Never installed from. */
  readonly stale?: boolean
}

/** What a check is asked about before anything is written. */
export interface ProvisionCandidate {
  readonly appId: string
  readonly version?: string
  readonly dir?: string
  readonly catalogUrl?: string
}

/** A refusal given by a check, kept as it is. */
export interface ProvisionRefusal {
  readonly code: string
  readonly reason: string
}

/** A check run before a write. Returns a refusal, or undefined to let it through. */
export type ProvisionCheck = (candidate: ProvisionCandidate) => Promise<ProvisionRefusal | undefined>

export type ProvisionAction = "installed" | "updated" | "unchanged" | "kept" | "refused"
export type ProvisionKeptReason = "installed-by-hand" | "other-source" | "data-location" | "folder-unavailable" | "catalog-stale" | "refused"

export interface ProvisionResult extends LinkRouteNote {
  readonly appId: string
  readonly action: ProvisionAction
  /** Why the app was kept (or refused). */
  readonly reason?: ProvisionKeptReason
  /** Plain-language text for `reason`. */
  readonly message?: string
  /** The refusal of a check, exactly as it gave it. */
  readonly refusal?: ProvisionRefusal
  readonly installedVersion?: string
  readonly offeredVersion?: string
  /** The record after the call (absent when nothing is installed). */
  readonly record?: InstalledApp
  /** Where the previous record was saved before it was replaced. */
  readonly replacedRecordPath?: string
  readonly warnings?: readonly string[]
}

export type ProvisionOutcome = ({ readonly ok: true } & ProvisionResult) | { readonly ok: false; readonly error: string }

/** `present`; `absent` (the folder, and its mount point if it has one, are really gone); `unavailable` (any other case: a disk that is not mounted, a read error). */
export type FolderState = "present" | "absent" | "unavailable"

export interface ProvisionFacts {
  readonly existing?: { readonly source?: AppSource }
  /** Where the recorded folder of the existing app is: there, really absent, or cannot be told. */
  readonly existingDir: FolderState
  readonly offer:
    | { readonly kind: "dir"; readonly sameDir: boolean; readonly newer: boolean }
    | { readonly kind: "catalog"; readonly sameCatalog: boolean; readonly isUpdate: boolean }
}

export type ProvisionDecision =
  | { readonly action: "install" }
  /** The recorded folder is gone: install over the record (its copy is saved first). */
  | { readonly action: "install-replacing" }
  | { readonly action: "update" }
  | { readonly action: "unchanged" }
  | { readonly action: "keep"; readonly reason: "installed-by-hand" | "other-source" | "folder-unavailable" }

const isRemote = (source: AppSource | undefined): boolean => source !== undefined && source.kind !== "local"

/** The decision table, before the checks. */
export function decideProvision(facts: ProvisionFacts): ProvisionDecision {
  const { existing, offer } = facts
  if (existing === undefined) return { action: "install" }
  if (offer.kind === "dir" && offer.sameDir) return offer.newer ? { action: "update" } : { action: "unchanged" }
  if (facts.existingDir === "unavailable") return { action: "keep", reason: "folder-unavailable" }
  if (facts.existingDir === "absent") return { action: "install-replacing" }
  if (offer.kind === "catalog" && offer.sameCatalog && isRemote(existing.source)) {
    return offer.isUpdate ? { action: "update" } : { action: "unchanged" }
  }
  return { action: "keep", reason: isRemote(existing.source) ? "other-source" : "installed-by-hand" }
}

type InstallResult =
  | ({ ok: true; record: InstalledApp; warnings?: string[] } & LinkRouteNote)
  | { ok: false; error: string }

/** A package fetched into a temporary folder, not yet swapped in. */
export interface ProvisionStaged {
  /** Folder name under the apps folder the package would be swapped into. */
  readonly slug: string
  readonly tmpDir: string
  /** Path of the app inside the staged tree (`""` when it is the root). */
  readonly subdir: string
  readonly discard: () => Promise<void>
}

export interface ProvisionDeps<S extends ProvisionStaged = ProvisionStaged> {
  readonly getApp: (appId: string) => InstalledApp | undefined
  /** Every installed app, to see whose folder a package would land in. */
  readonly listApps: () => readonly InstalledApp[]
  /** `<daemon dir>/apps`: the previous record of a replaced app is saved under `.replaced/`. */
  readonly appsDir: string
  /** The `id` and `version` the APP.md of a folder declares, or undefined when it cannot be read. */
  readonly readDirIdentity: (dir: string) => Promise<{ id: string; version?: string } | undefined>
  /** Every catalog entry for an app; with `catalogUrl`, only the ones of that catalog. */
  readonly findCatalogOffers: (appId: string, catalogUrl?: string) => Promise<readonly ProvisionCatalogOffer[]>
  /** The message of the data-location control for this app and folder, or undefined when the location is allowed. */
  readonly checkDataLocation: (appId: string, dir: string, previousDataDir?: string) => Promise<string | undefined>
  /** Where a folder is (default: `probeFolder`). */
  readonly probeFolder?: (dir: string) => Promise<FolderState>
  /** Where the folder a catalog package would be swapped into is (default: `probeFolder`, the real one). */
  readonly probeTarget?: (dir: string) => Promise<FolderState>
  /** The data folder the app would use, or undefined when it cannot be told. Absent: none is checked. */
  readonly resolveDataDir?: (appId: string, dir: string) => Promise<string | undefined>
  readonly installFromDir: (dir: string) => Promise<InstallResult>
  /** Fetch a catalog entry's package into a temporary folder. Nothing is installed. */
  readonly stageEntry: (offer: ProvisionCatalogOffer) => Promise<S>
  /** Swap a staged package in and install it. */
  readonly installStaged: (staged: S, offer: ProvisionCatalogOffer) => Promise<InstallResult>
  /** Checks such as a usage right. None given: everything passes. */
  readonly check?: ProvisionCheck
  readonly now?: () => Date
}

const realOf = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

const MOUNT_ROOT = [/^(\/Volumes\/[^/]+)(?:\/|$)/, /^(\/media\/[^/]+\/[^/]+)(?:\/|$)/, /^(\/mnt\/[^/]+)(?:\/|$)/]

/** The mount point a path lives under (`/Volumes/<name>`, `/media/<user>/<name>`, `/mnt/<name>`), if it is under one. */
export function mountRootOf(path: string): string | undefined {
  for (const re of MOUNT_ROOT) {
    const m = re.exec(path)
    if (m?.[1] !== undefined) return m[1]
  }
  return undefined
}

const ABSENT = new Set(["ENOENT", "ENOTDIR"])
const codeOf = (err: unknown): string | undefined => (err as { code?: string } | null)?.code

/**
 * Where a folder is. Only ENOENT / ENOTDIR count as absent, and not when the
 * folder sits under a mount point that is itself missing (an unplugged disk):
 * that, and every other error, is `unavailable`. `statDir` is injectable, so
 * this runs without a real disk.
 */
export async function probeFolder(
  dir: string,
  statDir: (path: string) => Promise<{ isDirectory(): boolean }> = stat,
): Promise<FolderState> {
  try {
    return (await statDir(dir)).isDirectory() ? "present" : "absent"
  } catch (err) {
    if (!ABSENT.has(codeOf(err) ?? "")) return "unavailable"
  }
  const root = mountRootOf(dir)
  if (root === undefined) return "absent"
  if (root === dir) return "unavailable"
  try {
    await statDir(root)
    return "absent"
  } catch {
    return "unavailable"
  }
}

async function appMdMtime(dir: string): Promise<number | undefined> {
  try {
    return (await stat(join(dir, ".agentproto", "APP.md"))).mtimeMs
  } catch {
    return undefined
  }
}

const locks = new Map<string, Promise<unknown>>()
/** One provision at a time per app id. */
function withLock<T>(appId: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(appId) ?? Promise.resolve()).catch(() => undefined).then(fn)
  const tail = run.catch(() => undefined)
  locks.set(appId, tail)
  void tail.then(() => {
    if (locks.get(appId) === tail) locks.delete(appId)
  })
  return run
}

function describeSource(app: InstalledApp): string {
  const s = app.source
  return s !== undefined && s.kind !== "local" ? s.url : app.dir
}

async function guardedCheck(check: ProvisionCheck | undefined, candidate: ProvisionCandidate): Promise<ProvisionRefusal | undefined> {
  if (check === undefined) return undefined
  try {
    return await check(candidate)
  } catch (err) {
    return { code: "check-failed", reason: `The install check could not run: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** Provision an app. Never moves, copies or deletes data; never retries. */
export async function provisionApp<S extends ProvisionStaged>(request: ProvisionRequest, deps: ProvisionDeps<S>): Promise<ProvisionOutcome> {
  if ("dir" in request) {
    const identity = await deps.readDirIdentity(request.dir)
    if (identity === undefined) return { ok: false, error: `Cannot read the app at "${request.dir}".` }
    if (request.appId !== undefined && request.appId !== identity.id) {
      return { ok: false, error: `The app at "${request.dir}" is "${identity.id}", not "${request.appId}".` }
    }
    return withLock(identity.id, () => provisionDir(request.dir, identity, deps))
  }
  return withLock(request.appId, () => provisionCatalog(request, deps))
}

type Prepared = { readonly error: string } | { readonly install: () => Promise<InstallResult> }

interface Write {
  readonly candidate: ProvisionCandidate
  /** Runs after the checks and before anything is written; may refuse. */
  readonly prepare: () => Promise<Prepared>
  readonly offeredVersion?: string
}

const folderOf = (deps: { readonly probeFolder?: (dir: string) => Promise<FolderState> }, dir: string): Promise<FolderState> => (deps.probeFolder ?? probeFolder)(dir)

async function provisionDir<S extends ProvisionStaged>(dir: string, identity: { id: string; version?: string }, deps: ProvisionDeps<S>): Promise<ProvisionOutcome> {
  const existing = deps.getApp(identity.id)
  const existingDir: FolderState = existing === undefined ? "absent" : await folderOf(deps, existing.dir)
  const sameDir = existing !== undefined && realOf(existing.dir) === realOf(dir)
  let newer = false
  if (existing !== undefined && sameDir) {
    const mtime = await appMdMtime(dir)
    newer =
      (mtime !== undefined && mtime > Date.parse(existing.updatedAt)) ||
      (identity.version !== undefined && identity.version !== existing.version)
  }
  const decision = decideProvision({ ...(existing !== undefined ? { existing } : {}), existingDir, offer: { kind: "dir", sameDir, newer } })
  const write: Write = {
    candidate: { appId: identity.id, ...(identity.version !== undefined ? { version: identity.version } : {}), dir },
    prepare: async () => ({ install: () => deps.installFromDir(dir) }),
    ...(identity.version !== undefined ? { offeredVersion: identity.version } : {}),
  }
  return carryOut(identity.id, existing, decision, write, dir, deps)
}

/** Stage the package, and refuse it, with nothing written, unless it is the asked app and lands in no other app's folder. */
async function prepareEntry<S extends ProvisionStaged>(appId: string, offer: ProvisionCatalogOffer, deps: ProvisionDeps<S>): Promise<Prepared> {
  let staged: S
  try {
    staged = await deps.stageEntry(offer)
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
  const refuse = async (error: string): Promise<Prepared> => {
    await staged.discard().catch(() => undefined)
    return { error }
  }
  const identity = await deps.readDirIdentity(staged.subdir === "" ? staged.tmpDir : join(staged.tmpDir, staged.subdir))
  if (identity === undefined) return refuse(`The package for "${appId}" has no readable APP.md; nothing was installed.`)
  if (identity.id !== appId) return refuse(`The package declares "${identity.id}", not "${appId}"; nothing was installed.`)
  const target = resolve(deps.appsDir, staged.slug)
  const holder = appHoldingFolder(deps.listApps(), target, appId)
  if (holder !== undefined) {
    return refuse(`The folder "${target}" holds "${holder.appId}"; "${appId}" was not installed.`)
  }
  // A folder no installed app occupies (the app's own, when it is installed there, is left as it is) is either what an
  // uninstall left of this very app, or something else's: that one is refused, untouched.
  const occupied = deps.listApps().some(a => resolve(a.dir) === target || resolve(a.dir).startsWith(target + sep))
  if (!occupied && (await (deps.probeTarget ?? probeFolder)(target)) === "present") {
    const appDir = staged.subdir === "" ? target : join(target, staged.subdir)
    const found = await inspectLeftoverFolder({
      folder: target,
      appDir,
      appId,
      dataDir: deps.resolveDataDir !== undefined ? await deps.resolveDataDir(appId, appDir) : undefined,
      readIdentity: deps.readDirIdentity,
    })
    if (found.kind === "foreign") {
      return refuse(`The folder "${found.folder}" already exists and does not hold "${appId}" (its APP.md is missing, unreadable or names another app); it was left untouched and "${appId}" was not installed.`)
    }
    if (found.kind === "data-inside") {
      return refuse(`The data folder "${found.data}" of "${appId}" lies inside the folder "${found.folder}" of an earlier installation; both were left untouched and "${appId}" was not installed. Move the data out of that folder first.`)
    }
  }
  return { install: () => deps.installStaged(staged, offer) }
}

async function provisionCatalog<S extends ProvisionStaged>(request: { appId: string; catalogUrl?: string }, deps: ProvisionDeps<S>): Promise<ProvisionOutcome> {
  const found = await deps.findCatalogOffers(request.appId, request.catalogUrl)
  const existing = deps.getApp(request.appId)
  const recordedCatalog = existing?.source !== undefined && existing.source.kind !== "local" ? existing.source.catalogId : undefined
  // With no catalog named, the one the record came from is read first.
  const scoped = request.catalogUrl !== undefined ? found.filter(o => o.catalogUrl === request.catalogUrl) : found
  // An old copy of a catalog tells what it listed, not what is current: nothing is installed or updated from it.
  const offers = scoped.filter(o => o.stale !== true)
  const offer = offers.find(o => o.catalogUrl === recordedCatalog?.url) ?? offers[0]
  if (offer === undefined && scoped.length > 0) {
    const where = request.catalogUrl !== undefined ? `The catalog "${request.catalogUrl}"` : "The catalog"
    if (existing === undefined) {
      return { ok: false, error: `${where} could only be read from an old copy, so "${request.appId}" was not installed.` }
    }
    return {
      ok: true,
      appId: request.appId,
      action: "kept",
      reason: "catalog-stale",
      message: `${where} could only be read from an old copy, so "${request.appId}" was left as it is.`,
      ...(existing.version !== undefined ? { installedVersion: existing.version } : {}),
      record: existing,
    }
  }
  if (offer === undefined) {
    return { ok: false, error: request.catalogUrl !== undefined ? `The catalog "${request.catalogUrl}" does not list "${request.appId}".` : `No catalog lists "${request.appId}".` }
  }
  const existingDir: FolderState = existing === undefined ? "absent" : await folderOf(deps, existing.dir)
  const sameCatalog = recordedCatalog !== undefined && recordedCatalog.url === offer.catalogUrl && recordedCatalog.appId === request.appId
  const isUpdate = existing !== undefined && sameCatalog && isCatalogUpdate(existing, offer.entry)
  const decision = decideProvision({ ...(existing !== undefined ? { existing } : {}), existingDir, offer: { kind: "catalog", sameCatalog, isUpdate } })
  // The folder is gone: the version the record has comes first, when the catalog the record came from (or, failing that,
  // the offer's own) still lists it. The same id in another catalog may be another app.
  let chosen = offer
  if (decision.action === "install-replacing" && existing?.version !== undefined && offer.entry.version !== existing.version) {
    const scope = recordedCatalog?.url ?? offer.catalogUrl
    const same = offers.find(o => o.catalogUrl === scope && o.entry.version === existing.version)
    if (same !== undefined) chosen = same
  }
  const entryVersion = chosen.entry.version
  const write: Write = {
    candidate: { appId: request.appId, ...(entryVersion !== undefined ? { version: entryVersion } : {}), catalogUrl: chosen.catalogUrl },
    prepare: () => prepareEntry(request.appId, chosen, deps),
    ...(entryVersion !== undefined ? { offeredVersion: entryVersion } : {}),
  }
  return carryOut(request.appId, existing, decision, write, undefined, deps)
}

async function carryOut<S extends ProvisionStaged>(
  appId: string,
  existing: InstalledApp | undefined,
  decision: ProvisionDecision,
  write: Write,
  dir: string | undefined,
  deps: ProvisionDeps<S>,
): Promise<ProvisionOutcome> {
  const installedVersion = existing?.version
  const versions = {
    ...(installedVersion !== undefined ? { installedVersion } : {}),
    ...(write.offeredVersion !== undefined ? { offeredVersion: write.offeredVersion } : {}),
  }
  if (decision.action === "unchanged") {
    return { ok: true, appId, action: "unchanged", ...versions, ...(existing !== undefined ? { record: existing } : {}) }
  }
  if (decision.action === "keep") {
    const message =
      decision.reason === "folder-unavailable"
        ? `"${appId}" was not replaced: its folder ${existing?.dir ?? ""} cannot be read right now (a disk may be disconnected). Nothing was changed.`
        : `"${appId}" is already installed from ${existing === undefined ? "another place" : describeSource(existing)}; kept as it is.`
    return { ok: true, appId, action: "kept", reason: decision.reason, message, ...versions, ...(existing !== undefined ? { record: existing } : {}) }
  }
  // From here the call would write: the checks come first, and nothing is written when one refuses.
  const stopped = (reason: ProvisionKeptReason, message: string, refusal?: ProvisionRefusal): ProvisionOutcome => ({
    ok: true,
    appId,
    action: existing !== undefined ? "kept" : "refused",
    reason,
    message,
    ...(refusal !== undefined ? { refusal } : {}),
    ...versions,
    ...(existing !== undefined ? { record: existing } : {}),
  })
  const refusal = await guardedCheck(deps.check, write.candidate)
  if (refusal !== undefined) return stopped("refused", refusal.reason, refusal)
  // A package from a catalog lands under the daemon's apps folder; its exact slug is only known once staged.
  const location = await deps.checkDataLocation(appId, dir ?? existing?.dir ?? deps.appsDir, existing?.dataDir)
  if (location !== undefined) {
    return stopped("data-location", `"${appId}" was not replaced: ${location}. Move its data with app_data_relocate, then install it again.`)
  }
  const prepared = await write.prepare()
  if ("error" in prepared) return { ok: false, error: prepared.error }
  let replacedRecordPath: string | undefined
  if (decision.action === "install-replacing" && existing !== undefined) {
    const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-")
    const folder = join(deps.appsDir, ".replaced")
    replacedRecordPath = join(folder, `${encodeURIComponent(appId)}-${stamp}.json`)
    await mkdir(folder, { recursive: true })
    await writeFile(replacedRecordPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8")
  }
  const result = await prepared.install()
  if (!result.ok) return { ok: false, error: result.error }
  return {
    ok: true,
    appId,
    action: decision.action === "update" ? "updated" : "installed",
    ...versions,
    ...(result.record.version !== undefined ? { offeredVersion: result.record.version } : {}),
    record: result.record,
    ...(result.linkRouteAdded !== undefined ? { linkRouteAdded: result.linkRouteAdded } : {}),
    ...(replacedRecordPath !== undefined ? { replacedRecordPath } : {}),
    ...(result.warnings !== undefined && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  }
}
