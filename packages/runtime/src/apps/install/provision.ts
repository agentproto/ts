import { realpathSync } from "node:fs"
import { mkdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { isCatalogUpdate, type AppCatalogEntry } from "../catalog.js"
import type { AppSource, InstalledApp } from "../registry.js"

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
export type ProvisionKeptReason = "installed-by-hand" | "other-source" | "data-location" | "refused"

export interface ProvisionResult {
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

export interface ProvisionFacts {
  readonly existing?: { readonly source?: AppSource }
  /** The recorded folder of the existing app is still there. */
  readonly existingDirExists: boolean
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
  | { readonly action: "keep"; readonly reason: "installed-by-hand" | "other-source" }

const isRemote = (source: AppSource | undefined): boolean => source !== undefined && source.kind !== "local"

/** The decision table, before the checks. */
export function decideProvision(facts: ProvisionFacts): ProvisionDecision {
  const { existing, offer } = facts
  if (existing === undefined) return { action: "install" }
  if (offer.kind === "dir" && offer.sameDir) return offer.newer ? { action: "update" } : { action: "unchanged" }
  if (!facts.existingDirExists) return { action: "install-replacing" }
  if (offer.kind === "catalog" && offer.sameCatalog && isRemote(existing.source)) {
    return offer.isUpdate ? { action: "update" } : { action: "unchanged" }
  }
  return { action: "keep", reason: isRemote(existing.source) ? "other-source" : "installed-by-hand" }
}

type InstallResult =
  | { ok: true; record: InstalledApp; warnings?: string[] }
  | { ok: false; error: string }

export interface ProvisionDeps {
  readonly getApp: (appId: string) => InstalledApp | undefined
  /** `<daemon dir>/apps`: the previous record of a replaced app is saved under `.replaced/`. */
  readonly appsDir: string
  /** The `id` and `version` the APP.md of a folder declares, or undefined when it cannot be read. */
  readonly readDirIdentity: (dir: string) => Promise<{ id: string; version?: string } | undefined>
  /** Every catalog entry for an app, the ones of `catalogUrl` first. */
  readonly findCatalogOffers: (appId: string, catalogUrl?: string) => Promise<readonly ProvisionCatalogOffer[]>
  /** The message of the data-location control for this app and folder, or undefined when the location is allowed. */
  readonly checkDataLocation: (appId: string, dir: string, previousDataDir?: string) => Promise<string | undefined>
  readonly installFromDir: (dir: string) => Promise<InstallResult>
  readonly installFromEntry: (offer: ProvisionCatalogOffer) => Promise<InstallResult>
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

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory()
  } catch {
    return false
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
export async function provisionApp(request: ProvisionRequest, deps: ProvisionDeps): Promise<ProvisionOutcome> {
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

interface Write {
  readonly candidate: ProvisionCandidate
  readonly install: () => Promise<InstallResult>
  readonly offeredVersion?: string
}

async function provisionDir(dir: string, identity: { id: string; version?: string }, deps: ProvisionDeps): Promise<ProvisionOutcome> {
  const existing = deps.getApp(identity.id)
  const existingDirExists = existing !== undefined && (await isDirectory(existing.dir))
  const sameDir = existing !== undefined && realOf(existing.dir) === realOf(dir)
  let newer = false
  if (existing !== undefined && sameDir) {
    const mtime = await appMdMtime(dir)
    newer =
      (mtime !== undefined && mtime > Date.parse(existing.updatedAt)) ||
      (identity.version !== undefined && identity.version !== existing.version)
  }
  const decision = decideProvision({ ...(existing !== undefined ? { existing } : {}), existingDirExists, offer: { kind: "dir", sameDir, newer } })
  const write: Write = {
    candidate: { appId: identity.id, ...(identity.version !== undefined ? { version: identity.version } : {}), dir },
    install: () => deps.installFromDir(dir),
    ...(identity.version !== undefined ? { offeredVersion: identity.version } : {}),
  }
  return carryOut(identity.id, existing, decision, write, dir, deps)
}

async function provisionCatalog(request: { appId: string; catalogUrl?: string }, deps: ProvisionDeps): Promise<ProvisionOutcome> {
  const offers = await deps.findCatalogOffers(request.appId, request.catalogUrl)
  const offer = offers[0]
  if (offer === undefined) return { ok: false, error: `No catalog lists "${request.appId}".` }
  const existing = deps.getApp(request.appId)
  const existingDirExists = existing !== undefined && (await isDirectory(existing.dir))
  const catalogId = existing?.source !== undefined && existing.source.kind !== "local" ? existing.source.catalogId : undefined
  const sameCatalog = catalogId !== undefined && catalogId.url === offer.catalogUrl && catalogId.appId === request.appId
  const isUpdate = existing !== undefined && sameCatalog && isCatalogUpdate(existing, offer.entry)
  const decision = decideProvision({ ...(existing !== undefined ? { existing } : {}), existingDirExists, offer: { kind: "catalog", sameCatalog, isUpdate } })
  // The folder is gone: the version the record has comes first, when a catalog still lists it.
  let chosen = offer
  if (decision.action === "install-replacing" && existing?.version !== undefined && offer.entry.version !== existing.version) {
    const same = offers.find(o => o.entry.version === existing.version)
    if (same !== undefined) chosen = same
  }
  const entryVersion = chosen.entry.version
  const write: Write = {
    candidate: { appId: request.appId, ...(entryVersion !== undefined ? { version: entryVersion } : {}), catalogUrl: chosen.catalogUrl },
    install: () => deps.installFromEntry(chosen),
    ...(entryVersion !== undefined ? { offeredVersion: entryVersion } : {}),
  }
  return carryOut(request.appId, existing, decision, write, undefined, deps)
}

async function carryOut(
  appId: string,
  existing: InstalledApp | undefined,
  decision: ProvisionDecision,
  write: Write,
  dir: string | undefined,
  deps: ProvisionDeps,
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
    const message = `"${appId}" is already installed from ${existing === undefined ? "another place" : describeSource(existing)}; kept as it is.`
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
  let replacedRecordPath: string | undefined
  if (decision.action === "install-replacing" && existing !== undefined) {
    const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-")
    const folder = join(deps.appsDir, ".replaced")
    replacedRecordPath = join(folder, `${encodeURIComponent(appId)}-${stamp}.json`)
    await mkdir(folder, { recursive: true })
    await writeFile(replacedRecordPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8")
  }
  const result = await write.install()
  if (!result.ok) return { ok: false, error: result.error }
  if (result.record.appId !== appId) {
    return { ok: false, error: `The package installed "${result.record.appId}", but "${appId}" was asked for.` }
  }
  return {
    ok: true,
    appId,
    action: decision.action === "update" ? "updated" : "installed",
    ...versions,
    ...(result.record.version !== undefined ? { offeredVersion: result.record.version } : {}),
    record: result.record,
    ...(replacedRecordPath !== undefined ? { replacedRecordPath } : {}),
    ...(result.warnings !== undefined && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  }
}
