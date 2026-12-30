/**
 * App-scoped durable data plane — path-traversal-guarded read/write/list
 * tools anchored under an installed app's DATA directory (`dataDir` on the
 * `AppRegistry` record, default `<data root>/<encoded appId>`), plus a
 * one-time migration of
 * legacy job-app data into the durable shape.
 *
 * Tools:
 *   app_data_read     read a file (JSON-parsed when it ends in `.json`)
 *   app_data_write    atomic write, JSON-stringified for `.json` paths
 *   app_data_list     list entries under an app-relative dir
 *   app_data_migrate  import legacy `ranked-jobs.json` + `dossiers/*` data
 *   app_state_append  append a validated event to the app's state ledger
 *                     (app-state.ts) — NOT granted to agent sessions (see
 *                     app-state.ts's access rule); runner + UI only
 *   app_state_get     fold the ledger to a snapshot + last N events
 *   app_state_list    filtered event listing (stage/item/kinds/since/limit)
 *
 * Unlike the generic fs-tools (workspace-rooted), everything here resolves
 * strictly under the app's data dir (or, for legacy files, its source dir)
 * and refuses to escape either.
 *
 * A session that carries an app boundary may only address its own app
 * (`ownAppId`); an app UI may only address its own app (app-tools.ts).
 *
 * ## Resolution rule (the contract app UIs and agents rely on)
 *
 * An app-relative path `p` resolves as follows — see `locateAppDataPath`:
 *
 * 1. **Primary root is `dataDir`** — `InstalledApp.dataDir`, defaulting to
 *    the data plan's `<data root>/<encoded appId>` (see app-data-plan.ts)
 *    for records that predate the field. Custom roots are set with
 *    `app_install {dataDir}` / `agentproto app install --data-dir`, or per
 *    app by the operator's `apps.dataDirs.<appId>` config key.
 * 2. **Legacy `data/` spelling collapses under the default layout.** Before
 *    `dataDir` existed the plane was anchored at `<dir>` and apps addressed
 *    files as `data/...`. When `dataDir` IS `<dir>/data`, a leading `data/`
 *    segment is redundant and dropped: `data/trips/x.json` and
 *    `trips/x.json` name the same file, for reads and writes alike. (A
 *    custom `dataDir` is a fresh, intentional layout — no collapse.)
 * 3. **Legacy root fallback - only while data still lives under the code
 *    dir.** If `p` - or its top-level folder - does not exist under
 *    `dataDir` but does under the app's source `dir`, it resolves under
 *    `dir`: reads find files written by pre-`dataDir` installs, writes
 *    update them in place (or land next to their siblings), and
 *    `app_data_list` merges the two views. The fallback is CUT for every
 *    app whose recorded data dir lies outside its code dir (a fresh
 *    install under the data plan, or a completed relocation): no
 *    `app_data_*` read or write resolves under the code dir any more, and
 *    neither does a listing merge the two views.
 *
 * Both roots get the same defence: `resolveAppDataPath` (no absolute paths,
 * no drive letters, no `..` climbing) plus a realpath check so a symlink
 * inside either root can never point outside it. The two marker files of
 * the availability guard (app-data-markers.ts) are reserved from the
 * plane: no read or write may resolve onto either.
 *
 * Every tool here runs behind the availability guard
 * (`assertAppDataAvailable`, below) before it reads or creates anything on
 * the app's data root or state root.
 *
 * Reserved: a future `store.sqlite` inside `dataDir`, exposed through an
 * `app_data_query` tool — not implemented here, but the data dir is where it
 * will live, which is one reason it must be separable from the source tree.
 */

import { randomBytes } from "node:crypto"
import { statSync } from "node:fs"
import { lstat, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { refuseProtectedPath, refuseSecretRead } from "../access/protected-files.js"
import type { AppRegistry, AppRegistryIssue, InstalledApp } from "./registry.js"
import {
  appDataPlanDir,
  appDataPlanRoot,
  configuredAppDataDir,
  configuredAppStateRoot,
  defaultAppDataRoot,
  defaultAppStateRoot,
  isDefaultAppDataRootPlan,
  isDefaultAppStateRootPlan,
} from "./data-plan.js"
import {
  APP_DATA_MARKER_FILE,
  APP_DATA_ROOT_MARKER_FILE,
  AppDataAvailabilityError,
  appMarkerFileExists,
  conflictMarkerError,
  findDataRootOf,
  missingDataError,
  readAppDataMarkerAt,
  unavailableNoMarkerError,
  unavailableRootIdError,
  writeAppDataMarker,
} from "./data-markers.js"
import { assertServed, callerScopes, type CallerScope, type CallerScopes } from "../permissions/caller-scope.js"
import { isAppRelocating } from "./data-relocating.js"
import {
  APP_STATE_APPEND_TOOL_NAME,
  APP_STATE_DIR,
  APP_STATE_KINDS,
  appendAppStateEvent,
  appStateEventInputSchema,
  appStateSnapshot,
  readAppStateEvents,
} from "./state.js"
import type { AppStateEvent } from "./state.js"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { readFrontMatter } from "@agentproto/manifest/front-matter"
import {
  DEFAULT_DATA_DICTIONARY_PATH,
  dataDictionaryEntryFor,
  dataTopLevelName,
  parseDataDictionary,
  type AppDataDictionary,
  type AppDataEnforcement,
} from "@agentproto/app"

type McpTextResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean }

/** Thrown when a relative app path resolves outside the app's own directory. */
export class AppPathTraversalError extends Error {
  readonly code = "APP_PATH_TRAVERSAL"
  constructor(relPath: string) {
    super(`app-data: path traversal rejected for "${relPath}" — must resolve inside the app dir.`)
    this.name = "AppPathTraversalError"
  }
}

/** The sub-directory of the app dir the data plane defaults to. */
export const DEFAULT_APP_DATA_SUBDIR = "data"

/** Absolute data root for an installed app: its persisted `dataDir`, else
 *  the data plan's default `<data root>/<encoded appId>` (app-data-plan.ts)
 *  for records written before the field existed — never the app's own code
 *  dir, which a reinstall or worktree cleanup can replace out from under
 *  the data. */
export function appDataDir(app: Pick<InstalledApp, "appId" | "dir" | "dataDir">): string {
  return app.dataDir ?? appDataPlanDir(app.appId)
}

/** True when the app's data root is the default `<dir>/data` — the only
 *  layout under which the legacy `data/` spelling is collapsed. A record
 *  with no `dataDir` counts as the default layout too: its files were
 *  written by a pre-dataDir install, addressed as `data/...`, and the
 *  collapse keeps that spelling working while the data itself now resolves
 *  under the data plan's root. */
export function isDefaultAppDataLayout(app: Pick<InstalledApp, "appId" | "dir" | "dataDir">): boolean {
  return app.dataDir === undefined || resolve(appDataDir(app)) === resolve(app.dir, DEFAULT_APP_DATA_SUBDIR)
}

// ---------------------------------------------------------------------------
// The availability guard (AIP-53 markers amendment)
// ---------------------------------------------------------------------------

/** `path` equals `root` or sits strictly below it (both plain absolute
 *  paths, no realpath: the guard reasons about the recorded layout, and the
 *  forbidden-locations control already owns the symlink side). */
function atOrUnder(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** True when the app's data dir is its own `<dir>/data`-style layout - i.e.
 *  recorded under the app's code dir. The marker scheme governs data dirs
 *  the plan owns (every dir OUTSIDE the code dir); a recorded dir still
 *  under the code dir is a pre-amendment install, pending relocation: it
 *  never had a root and gets none, and is served as-is under its
 *  `data-location-unsafe` / pending-relocation report. */
export function dataDirUnderCodeDir(app: Pick<InstalledApp, "appId" | "dir" | "dataDir">): boolean {
  return atOrUnder(resolve(appDataDir(app)), resolve(app.dir))
}

/** The dir a plane's guard walks up from: the data dir itself for the data
 *  plane; the state ledger's directory for the state plane (`stateDir` when
 *  the registry assigned one, else the legacy `<dataDir>/state`). */
export function appDataPlaneDir(app: Pick<InstalledApp, "appId" | "dir" | "dataDir" | "stateDir">, plane: AppDataPlane): string {
  if (plane === "state" && app.stateDir !== undefined) return resolve(app.stateDir)
  if (plane === "state") return resolve(join(appDataDir(app), APP_STATE_DIR))
  return resolve(appDataDir(app))
}

/** The two planes the availability guard covers. */
export type AppDataPlane = "data" | "state"

/** Options of {@link assertAppDataAvailable}. */
export interface AssertAppDataAvailableOptions {
  /** Which root is guarded: the app's data dir (`data`, the default) or its
   *  state ledger's dir (`state`). Data and state are two roots and MAY be
   *  configured apart, so each plane resolves and is guarded on its own. */
  plane?: AppDataPlane
  /** `write` (the default for anything that may create): a never-initialized
   *  app is FIRST-INITIALIZED when the root is available (dir created, app
   *  marker written, root id recorded), or refused with
   *  `APP_DATA_CONFLICT` when the existing dir is not adoptable.
   *  `read`: a never-initialized app only needs an initialized root;
   *  nothing is created or recorded. For an already-initialized app both
   *  modes check the same things. */
  mode: "read" | "write"
}

/**
 * THE availability guard (AIP-53 "The availability guard"): called before
 * any write, any start (a session spawn, a service start) and equally
 * before any read of the data plane or of the state ledger, on every call -
 * there is no once-per-session grant. It reads the root marker of the
 * plane's dir (the nearest marker-bearing ancestor, the dir itself
 * included, see `findDataRootOf`) and refuses, creating nothing:
 *
 * - `APP_DATA_UNAVAILABLE` - no ancestor carries the root marker (the root
 *   was never initialized with `agentproto app data init-root`, or the
 *   volume is absent), or the marker names a different root `id` than the
 *   one the record was initialized under (a renamed volume recreated
 *   empty, a placeholder, a wrong restore target).
 * - `APP_DATA_MISSING` - the root is available, but an initialized app's
 *   data directory or its `.agentproto-app-data.json` marker is gone. An
 *   initialized app whose data vanished is an incident to report, not an
 *   empty folder to recreate.
 * - `APP_DATA_CONFLICT` - the data dir exists but its marker is unreadable
 *   or names a different app or root. Nothing is overwritten, adopted or
 *   repaired. (A non-empty dir with NO marker file at all is the pre-A4
 *   install, adopted on the first write - see below.)
 *
 * A never-initialized app has no recorded root id yet: the guard only
 * checks that the root is initialized (a marker exists and parses, whatever
 * its `id`), and a `write`-mode call completes the first initialization
 * under it - recording that id, which the comparison applies from then on.
 *
 * The daemon's OWN default root on its internal disk (`~/.agentproto/app-data`
 * for data, `~/.agentproto/app-state` for state) is exempt from the root
 * marker for a never-initialized plane, and only while the operator has not
 * configured that root elsewhere: an install that predates the marker scheme
 * keeps being served instead of failing with `APP_DATA_UNAVAILABLE`. A
 * configured root, a per-app `apps.dataDirs` entry, or any recorded root id
 * keeps the strict marker requirement.
 *
 * A RECORDED `dataDir` / `stateDir` that lies outside every plan-managed
 * root is exempt the same way (an `app_install --data-dir` outside the
 * plan, a pre-plan install): no root marker is required for it, while a
 * recorded root id, a configured `apps.dataDirs.<appId>` entry, a dir under
 * the effective plan root, and any foreign/unreadable app marker keep their
 * existing refusals.
 *
 * A plane whose dir sits under the app's code dir (a pre-amendment install,
 * pending relocation) is exempt: the marker scheme governs plan-owned dirs
 * only, and that layout keeps its legacy fallback (`locateAppDataPath`
 * rule 3) until a relocation moves it out.
 */
export async function assertAppDataAvailable(
  appRegistry: AppRegistry,
  app: InstalledApp,
  opts: AssertAppDataAvailableOptions,
): Promise<void> {
  const plane: AppDataPlane = opts.plane ?? "data"
  // A relocation in flight copies the source and then re-checks its manifest:
  // any write landing mid-copy makes both the manifest and the SQLite copy
  // lie. Refuse every write for the whole operation (AIP-53 Relocation step
  // 1), whatever the plane's layout — including a pre-amendment dir under the
  // code dir, which the early return below would otherwise let through.
  if (opts.mode === "write" && isAppRelocating(app.appId)) {
    throw new AppDataAvailabilityError(
      "APP_DATA_UNAVAILABLE",
      `app "${app.appId}" is being relocated: writes are refused while its data dir is copied and ` +
        "verified, so neither the source manifest nor the copy can change mid-flight. Retry once the " +
        "relocation finishes.",
    )
  }
  const target = appDataPlaneDir(app, plane)
  if (atOrUnder(target, resolve(app.dir))) return
  const root = findDataRootOf(target)
  if (root === undefined) {
    // The default root the daemon owns on its internal disk may be served
    // WITHOUT a root marker for an install that predates the scheme (AIP-53
    // amendment: existing installs keep working). This is deliberately
    // narrow: only a never-initialized plane (no recorded root id), only the
    // daemon's own default root, and only while the operator has not moved
    // that root elsewhere via config.
    if (!isLegacyDefaultRoot(app, plane, target) && !isRecordedLegacyDir(app, plane, target)) {
      throw unavailableNoMarkerError(app.appId, target, plane)
    }
    // Legacy mode drops only the ROOT-marker requirement. An app dir that is
    // still suspect (a foreign or unreadable app marker) stays a CONFLICT on
    // both reads and writes; a dir with files and no marker is served (and a
    // later write adopts it where a root id exists).
    if (plane === "data") await assertNoForeignDataDir(app, target, undefined)
    return
  }

  if (plane === "data") {
    if (app.dataRootId !== undefined) {
      if (root.marker.id !== app.dataRootId) {
        throw unavailableRootIdError(app.appId, root.rootDir, root.marker.id, app.dataRootId, plane)
      }
      const marker = readAppDataMarkerAt(target)
      if (!directoryExists(target) || marker === undefined) throw missingDataError(app.appId, target)
      if (marker.appId !== app.appId || marker.rootId !== root.marker.id) {
        throw conflictMarkerError(
          app.appId,
          target,
          marker.appId !== app.appId
            ? `names app "${marker.appId}", not this app`
            : `names root "${marker.rootId}", not the root it sits on ("${root.marker.id}")`,
        )
      }
      return
    }
    if (opts.mode === "read") {
      await assertNoForeignDataDir(app, target, root.marker.id)
      return
    }
    await initializeAppData(appRegistry, app, target, root)
    return
  }

  // State plane: the state dir carries no app marker (it is simply reused);
  // only the root identity is compared once a first guarded write recorded it.
  if (app.stateRootId !== undefined) {
    if (root.marker.id !== app.stateRootId) {
      throw unavailableRootIdError(app.appId, root.rootDir, root.marker.id, app.stateRootId, plane)
    }
    return
  }
  if (opts.mode === "write") appRegistry.markAppDataInitialized(app.appId, { stateRootId: root.marker.id })
}

/** True when a marker-less `target` is the daemon's own default root and may
 *  be served in legacy mode: the plane was never initialized (no recorded
 *  root id - an initialized plane whose marker vanished is still refused),
 *  the effective root is the built-in default rather than an operator
 *  configuration, and `target` really sits under that default root. A
 *  configured `apps.dataDirs.<appId>` or `apps.stateRoot`, or a non-default
 *  `apps.dataRoot` / `AGENTPROTO_APP_DATA_ROOT`, keeps the marker
 *  requirement: there, an absent marker is still a refusal. */
function isLegacyDefaultRoot(app: InstalledApp, plane: AppDataPlane, target: string): boolean {
  if (plane === "data") {
    if (app.dataRootId !== undefined) return false
    if (!isDefaultAppDataRootPlan()) return false
    if (configuredAppDataDir(app.appId) !== undefined) return false
    return atOrUnder(target, defaultAppDataRoot())
  }
  if (app.stateRootId !== undefined) return false
  if (!isDefaultAppStateRootPlan()) return false
  return atOrUnder(target, defaultAppStateRoot())
}

/** True when a marker-less `target` is a RECORDED data/state dir that lies
 *  outside every plan-managed root and may be served in legacy mode - the
 *  same "existing installs keep working" promise, for a dir the operator
 *  (or a pre-plan install) pointed elsewhere: a `dataDir` / `stateDir`
 *  recorded on the app that sits outside the plan's effective root. This is
 *  what a `app_install --data-dir` (or a pre-A2 install kept outside the
 *  plan, e.g. a directory under the user's home) relies on. It stays narrow:
 *  the plane was
 *  never initialized (a recorded root id still refuses, since its marker
 *  vanished), a configured `apps.dataDirs.<appId>` entry keeps the marker
 *  requirement (that dir IS plan-managed), and a recorded dir UNDER the
 *  effective plan root is not legacy - it is plan-managed and must carry the
 *  marker. State mirrors data on the effective state root
 *  (`apps.stateRoot` else the daemon's default). */
function isRecordedLegacyDir(app: InstalledApp, plane: AppDataPlane, target: string): boolean {
  if (plane === "data") {
    if (app.dataDir === undefined) return false
    if (app.dataRootId !== undefined) return false
    if (configuredAppDataDir(app.appId) !== undefined) return false
    return !atOrUnder(target, appDataPlanRoot())
  }
  if (app.stateDir === undefined) return false
  if (app.stateRootId !== undefined) return false
  const effectiveStateRoot = configuredAppStateRoot() ?? defaultAppStateRoot()
  return !atOrUnder(target, effectiveStateRoot)
}

/** Whether `dir` exists and is a directory (the guard's own probe - the
 *  marker read already tells a missing dir from a missing marker file). */
function directoryExists(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/** A read of a NEVER-initialized app's data plane still refuses a suspect
 *  data dir (APP_DATA_CONFLICT): an unreadable or foreign marker is the exact
 *  silent mix-up the markers exist to turn into a refusal - serving another
 *  app's files as this one's would be the mix-up succeeding. Two cases are
 *  served instead of refused, both because they are the pre-A4 install the
 *  amendment must keep working: a marker naming this app under this root is
 *  the app's own data a later write adopts, and a non-empty dir with no
 *  marker file at all is adopted on the first write. A missing or empty dir
 *  reads as empty (the app's honest state). `rootId` is undefined on the
 *  marker-less legacy default root, where no root identity exists to compare. */
async function assertNoForeignDataDir(
  app: InstalledApp,
  dataDir: string,
  rootId: string | undefined,
): Promise<void> {
  if (!directoryExists(dataDir)) return
  const marker = readAppDataMarkerAt(dataDir)
  if (marker !== undefined) {
    if (marker.appId === app.appId && (rootId === undefined || marker.rootId === rootId)) return
    throw conflictMarkerError(
      app.appId,
      dataDir,
      marker.appId !== app.appId
        ? `names app "${marker.appId}", not this app`
        : `names root "${marker.rootId}", not the root it sits on ("${rootId ?? "?"}")`,
    )
  }
  if (appMarkerFileExists(dataDir)) {
    throw conflictMarkerError(app.appId, dataDir, "exists but cannot be read (it does not parse)")
  }
  // A non-empty directory without a marker file is the pre-A4 install: it is
  // adopted on the first write, so reads serve it rather than refusing.
}

/** A first initialization (write-mode guard on a never-initialized app):
 *  a missing or empty directory is initialized normally; a directory whose
 *  marker names this app AND this root is ADOPTED (the data survived an
 *  uninstall or a lost record - the record simply re-marks the app as
 *  initialized under that root); a directory with data but NO marker file at
 *  all is the pre-A4 install and is ADOPTED too (the app marker is written
 *  and the root id recorded, leaving its files in place). Anything suspect -
 *  an unreadable marker, a marker naming another app or another root - is
 *  refused with `APP_DATA_CONFLICT` and left untouched. */
async function initializeAppData(
  appRegistry: AppRegistry,
  app: InstalledApp,
  dataDir: string,
  root: { rootDir: string; marker: { id: string } },
): Promise<void> {
  const existingMarker = readAppDataMarkerAt(dataDir)
  if (existingMarker !== undefined) {
    if (existingMarker.appId === app.appId && existingMarker.rootId === root.marker.id) {
      appRegistry.markAppDataInitialized(app.appId, { dataRootId: root.marker.id })
      return
    }
    throw conflictMarkerError(
      app.appId,
      dataDir,
      existingMarker.appId !== app.appId
        ? `names app "${existingMarker.appId}", not this app`
        : `names root "${existingMarker.rootId}", not the root it sits on ("${root.marker.id}")`,
    )
  }
  // No parseable marker. A marker FILE that does not parse is still suspect
  // (refused); the absence of any marker file over existing files is the
  // pre-A4 install and is adopted below.
  if (appMarkerFileExists(dataDir)) {
    throw conflictMarkerError(app.appId, dataDir, "exists but cannot be read (it does not parse)")
  }
  await mkdir(dataDir, { recursive: true })
  writeAppDataMarker(dataDir, app.appId, root.marker.id)
  appRegistry.markAppDataInitialized(app.appId, { dataRootId: root.marker.id })
}

/** The two marker file names are reserved from the plane: no
 *  `app_data_read` and no `app_data_write`, agent or UI alike, may resolve
 *  onto either - they carry the identity the availability guard trusts, and
 *  the writers the plane allowlists must not be able to rewrite the facts
 *  that decide whether the plane is served at all. A call whose resolved
 *  target is one of the two is rejected like a traversal attempt
 *  (`app_data_list` may still show them, so an operator can see that a root
 *  is marked). */
export function assertNotReservedMarkerPath(relPath: string): void {
  const name = basename(normalize(relPath))
  // Case-insensitive on purpose: the plane may run on a case-insensitive
  // filesystem (macOS APFS), where ".Agentproto-App-Data.JSON" and
  // ".agentproto-app-data.json" name the SAME file - a cased compare would
  // let an allowlisted writer reach the marker through its other spelling.
  const lowered = name.toLowerCase()
  if (lowered === APP_DATA_ROOT_MARKER_FILE || lowered === APP_DATA_MARKER_FILE) {
    throw new Error(
      `app-data: "${relPath}" resolves onto the reserved marker file "${name}" - marker files carry the ` +
        "identity the availability guard trusts and cannot be read or written through the data plane.",
    )
  }
}

/**
 * The availability audit: run the guard in read mode for every installed
 * app, both planes, and report each refusal to the registry as a
 * `data-unavailable` / `data-missing` issue (visible in `app_list`'s
 * `registryProblems` and `daemon_health`), naming the `init-root` command.
 * The audit is a REPORT, never a refusal - the per-call guard is the
 * refusal - and it creates nothing: the whole point is that a host whose
 * data root is not initialized (or whose volume walked away) lists its
 * apps as unavailable instead of failing obscurely. Called at boot and by
 * the periodic sweep (index.ts); `setDataAvailabilityIssues` makes re-runs
 * idempotent. Returns the issues it reported.
 */
export async function auditAppDataAvailability(
  appRegistry: AppRegistry,
): Promise<readonly (Omit<AppRegistryIssue, "kind"> & { kind: "data-unavailable" | "data-missing" })[]> {
  const issues: (Omit<AppRegistryIssue, "kind"> & { kind: "data-unavailable" | "data-missing" })[] = []
  for (const app of appRegistry.listApps()) {
    for (const plane of ["data", "state"] as const) {
      let failure: AppDataAvailabilityError | undefined
      try {
        await assertAppDataAvailable(appRegistry, app, { plane, mode: "read" })
      } catch (err) {
        if (err instanceof AppDataAvailabilityError) failure = err
        else throw err
      }
      if (failure === undefined) continue
      issues.push({
        kind: failure.code === "APP_DATA_MISSING" ? "data-missing" : "data-unavailable",
        appId: app.appId,
        dir: appDataPlaneDir(app, plane),
        problems: [failure.message],
      })
    }
  }
  appRegistry.setDataAvailabilityIssues(issues)
  return issues
}

/** Drop a redundant leading `data/` segment (rule 2 above). Pure string
 *  work on the normalized path — the traversal guard still runs on the
 *  result, so `data/../../x` is rejected exactly as `../x` would be. */
export function collapseLegacyDataPrefix(relPath: string): string {
  const n = normalize(relPath)
  if (n === DEFAULT_APP_DATA_SUBDIR) return "."
  const prefix = DEFAULT_APP_DATA_SUBDIR + sep
  if (n.startsWith(prefix)) {
    const rest = n.slice(prefix.length)
    return rest === "" ? "." : rest
  }
  return relPath
}

// Invariant: the only path-escape defence that matters.
// `resolve` collapses `..` and `.` segments, so the only reliable check is
// that the resolved target is `root` itself or strictly below it. Without
// this a relative `../../secret` (or a nested `a/../../b`) silently climbs
// out of the app dir into unrelated host files.
export function resolveAppDataPath(appDir: string, relPath: string): string {
  if (isAbsolute(relPath)) throw new AppPathTraversalError(relPath)
  // Reject drive-letter prefixes so a Windows-form "C:foo" can never be
  // misinterpreted as a relative segment on a drive-based host.
  if (/^[A-Za-z]:/.test(relPath)) throw new AppPathTraversalError(relPath)
  const root = resolve(appDir)
  const target = resolve(appDir, relPath)
  const rootWithSep = root.endsWith(sep) ? root : root + sep
  if (target !== root && !target.startsWith(rootWithSep)) {
    throw new AppPathTraversalError(relPath)
  }
  return target
}

/** The two roots an app-relative path may resolve under. */
export interface AppDataRoots {
  /** Data root (rule 1) — realpath'd when it exists, else the resolved
   *  absolute path it will be created at. */
  readonly dataRoot: string
  readonly dataRootExists: boolean
  /** The app's source dir (rule 3), realpath'd. Undefined when it is gone
   *  — then only the data root is consulted. */
  readonly legacyRoot: string | undefined
  /** Whether rule 2 (`data/` prefix collapse) applies. */
  readonly defaultLayout: boolean
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

async function realpathMaybe(p: string): Promise<string | undefined> {
  try {
    return await realpath(p)
  } catch {
    return undefined
  }
}

/** Resolve both roots for an installed app. With `ensureDataDir`, the data
 *  dir is created first (the write path) so it can be realpath-normalized -
 *  callers run {@link assertAppDataAvailable} first, so the lazy creation
 *  only ever happens on the far side of the guard.
 *
 *  The legacy root (rule 3) is consulted ONLY while the app's data dir sits
 *  under its own code dir - a pre-amendment install, pending relocation,
 *  whose files still live there. For every app whose recorded data dir lies
 *  outside its code dir (a fresh install under the data plan, or a completed
 *  relocation) the fallback is CUT: no `app_data_*` read or write resolves
 *  under the code dir any more, and neither does a listing merge the two
 *  views. */
export async function resolveAppDataRoots(
  app: Pick<InstalledApp, "appId" | "dir" | "dataDir">,
  opts?: { ensureDataDir?: boolean },
): Promise<AppDataRoots> {
  const dataDir = resolve(appDataDir(app))
  if (opts?.ensureDataDir) await mkdir(dataDir, { recursive: true })
  const realData = await realpathMaybe(dataDir)
  const legacyRoot = dataDirUnderCodeDir(app) ? await realpathMaybe(app.dir) : undefined
  return {
    dataRoot: realData ?? dataDir,
    dataRootExists: realData !== undefined,
    legacyRoot,
    defaultLayout: isDefaultAppDataLayout(app),
  }
}

/** The real location a path resolves to, even when it does not exist yet: the
 *  nearest existing ancestor is resolved and the missing tail is appended. A
 *  link that dangles on the way is refused (a write would create its
 *  destination, wherever that is). */
async function realWithTail(target: string): Promise<string> {
  let cur = target
  const tail: string[] = []
  for (;;) {
    try {
      return join(await realpath(cur), ...tail)
    } catch {
      let isLink = false
      try {
        isLink = (await lstat(cur)).isSymbolicLink()
      } catch {
        // not there at all: climb
      }
      if (isLink) throw new AppPathTraversalError(target)
      const parent = dirname(cur)
      if (parent === cur) return target
      tail.unshift(basename(cur))
      cur = parent
    }
  }
}

/** Symlink escape defence — resolve the target (or, for a path that does not
 *  exist yet, its nearest existing parent) and assert it lands inside `root`.
 *  Call it again right before a write: a link can appear in between. */
export async function assertRealInside(root: string, target: string): Promise<void> {
  const real = await realWithTail(target)
  const realRoot = await realWithTail(root)
  const rootWithSep = realRoot.endsWith(sep) ? realRoot : realRoot + sep
  if (real !== realRoot && !real.startsWith(rootWithSep)) {
    throw new AppPathTraversalError(target)
  }
}

export interface LocatedAppDataPath {
  /** Absolute path the app-relative input resolves to. */
  readonly target: string
  /** The root it was resolved under (`dataRoot` or `legacyRoot`). */
  readonly root: string
  /** True when rule 3 kicked in (resolved under the app's source dir). */
  readonly legacy: boolean
  /** Same-relative-path twin under the OTHER root, when it exists too —
   *  `app_data_list` merges the two directory views. */
  readonly sibling?: string
}

function firstSegment(rel: string): string | undefined {
  const n = normalize(rel)
  const seg = n.split(sep).find(s => s !== "" && s !== ".")
  return seg === undefined || seg === ".." ? undefined : seg
}

/**
 * Apply the resolution rule to one app-relative path. Throws
 * `AppPathTraversalError` when the path escapes whichever root it lands
 * under; never creates anything.
 */
export async function locateAppDataPath(roots: AppDataRoots, relPath: string): Promise<LocatedAppDataPath> {
  const rel = roots.defaultLayout ? collapseLegacyDataPrefix(relPath) : relPath
  const primary = resolveAppDataPath(roots.dataRoot, rel)
  await assertRealInside(roots.dataRoot, primary)
  const primaryExists = await pathExists(primary)

  // Rule 3 — the legacy root is consulted with the path AS SPELLED by the
  // caller (pre-dataDir installs anchored `<dir>/<relPath>` verbatim).
  let legacyTarget: string | undefined
  if (roots.legacyRoot !== undefined) {
    try {
      legacyTarget = resolveAppDataPath(roots.legacyRoot, relPath)
    } catch {
      legacyTarget = undefined
    }
    if (legacyTarget === primary) legacyTarget = undefined
  }
  let legacyExists = false
  if (legacyTarget !== undefined) {
    await assertRealInside(roots.legacyRoot!, legacyTarget)
    legacyExists = await pathExists(legacyTarget)
  }

  if (primaryExists) {
    return {
      target: primary,
      root: roots.dataRoot,
      legacy: false,
      ...(legacyExists && legacyTarget !== undefined ? { sibling: legacyTarget } : {}),
    }
  }
  if (legacyExists && legacyTarget !== undefined) {
    return { target: legacyTarget, root: roots.legacyRoot!, legacy: true }
  }

  // Neither exists yet: a brand-new path lands under the data root — unless
  // its top-level folder already lives under the legacy root and not under
  // the data root, in which case it joins its siblings there.
  const top = firstSegment(relPath)
  if (top !== undefined && roots.legacyRoot !== undefined && legacyTarget !== undefined) {
    const primaryTop = resolveAppDataPath(roots.dataRoot, roots.defaultLayout ? collapseLegacyDataPrefix(top) : top)
    const legacyTop = resolveAppDataPath(roots.legacyRoot, top)
    if (legacyTop !== primaryTop && !(await pathExists(primaryTop)) && (await pathExists(legacyTop))) {
      return { target: legacyTarget, root: roots.legacyRoot, legacy: true }
    }
  }
  return { target: primary, root: roots.dataRoot, legacy: false }
}

function textResult(body: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(body) }] }
}

function errorResult(text: string): {
  content: { type: "text"; text: string }[]
  isError: true
} {
  return { content: [{ type: "text", text: JSON.stringify({ error: text }) }], isError: true }
}

async function atomicWrite(filePath: string, data: string): Promise<void> {
  // The rename replaces what stands at the path, a link included.
  refuseProtectedPath(filePath, { subtree: true })
  await mkdir(dirname(filePath), { recursive: true })
  // An unpredictable name, created exclusively: a link left at a guessable name is never followed.
  const tmp = `${filePath}.tmp.${randomBytes(8).toString("hex")}`
  await writeFile(tmp, data, { encoding: "utf8", flag: "wx" })
  await rename(tmp, filePath)
}

async function writeRaw(roots: AppDataRoots, rel: string, data: string): Promise<void> {
  await atomicWrite((await locateAppDataPath(roots, rel)).target, data)
}

async function writeJson(roots: AppDataRoots, rel: string, value: unknown): Promise<void> {
  await writeRaw(roots, rel, JSON.stringify(value, null, 2) + "\n")
}

async function readTextMaybe(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch {
    return undefined
  }
}

async function readJsonMaybe(path: string): Promise<unknown> {
  const raw = await readTextMaybe(path)
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

interface LegacyRankedJob {
  jobId?: unknown
  id?: unknown
  title?: unknown
  company?: unknown
  location?: unknown
  description?: unknown
  score?: unknown
  tier?: unknown
  rationale?: unknown
  fitSignals?: unknown
  concerns?: unknown
  url?: unknown
  [key: string]: unknown
}

/** Normalize a legacy ranked job into the durable shape: `id` === `jobId`
 *  (both present), `applyUrl` derived from `url` when absent, `url` kept. */
function normalizeJob(raw: LegacyRankedJob): Record<string, unknown> {
  const jobId = raw.jobId ?? raw.id
  const out: Record<string, unknown> = { ...raw, id: jobId, jobId }
  if (out.applyUrl === undefined || out.applyUrl === null) out.applyUrl = raw.url
  return out
}

async function readDossierJobId(dossierDir: string): Promise<string | undefined> {
  const parsed = (await readJsonMaybe(join(dossierDir, "job.json"))) as
    | { jobId?: unknown; id?: unknown }
    | undefined
  if (!parsed || typeof parsed !== "object") return undefined
  const jobId = parsed.jobId ?? parsed.id
  return typeof jobId === "string" && jobId.length > 0 ? jobId : undefined
}

/** The data-dictionary policy in force for an installed app (AIP-53). Read
 *  from the app's own code dir at call time so an edited DATA.md takes
 *  effect without a reinstall. A missing/unreadable APP.md or DATA.md is not
 *  an error here: it simply means no enforcement (an app installed before
 *  its dictionary was written keeps working, with the install-time alert). */
export interface AppDataPolicy {
  readonly enforce: AppDataEnforcement
  readonly dictionary?: AppDataDictionary
}

export async function readAppDataPolicy(app: Pick<InstalledApp, "dir">): Promise<AppDataPolicy> {
  try {
    const source = await readFile(join(app.dir, ".agentproto", "APP.md"), "utf8")
    const frontmatter = readFrontMatter(source).data as { data?: unknown }
    const raw = frontmatter.data
    if (raw === undefined || raw === null) return { enforce: "warn" }
    const data = raw as { dictionary?: unknown; enforce?: unknown }
    const enforce: AppDataEnforcement = data.enforce === "strict" ? "strict" : "warn"
    const dictionaryPath =
      typeof data.dictionary === "string" && data.dictionary.trim() !== ""
        ? data.dictionary
        : DEFAULT_DATA_DICTIONARY_PATH
    let dictionarySource: string
    try {
      dictionarySource = await readFile(join(app.dir, dictionaryPath), "utf8")
    } catch {
      return { enforce }
    }
    const parsed = parseDataDictionary(dictionarySource)
    return parsed.ok ? { enforce, dictionary: parsed.dictionary } : { enforce }
  } catch {
    return { enforce: "warn" }
  }
}

export interface RegisterAppDataToolsOptions {
  appRegistry: AppRegistry
  /** Whose node scope decides which installed apps exist. Missing or refused: every tool refuses. */
  callerScope?: CallerScope
  /** Where trees are read from. Default: the daemon's shared instance. */
  scopes?: CallerScopes
  /** The app whose boundary the calling session carries (app-boundary.ts).
   *  When set, every tool here refuses any other appId. Absent = host call. */
  ownAppId?: string
}

export function registerAppDataTools(server: McpServer, opts: RegisterAppDataToolsOptions): void {
  const { appRegistry } = opts
  const scopes = opts.scopes ?? callerScopes
  // AIP-34 node scope: an app whose dir or data dir lies in a node the caller
  // cannot see is not installed as far as this caller is concerned.
  const visibleApp = (appId: string): InstalledApp | undefined => {
    assertServed(opts.callerScope)
    if (opts.ownAppId !== undefined && appId !== opts.ownAppId) {
      throw new Error(
        `refused: a session of app "${opts.ownAppId}" may only address its own app data, not "${appId}".`,
      )
    }
    const app = appRegistry.getApp(appId)
    if (!app) return undefined
    const visible =
      scopes.pathVisible(opts.callerScope, app.dir) && scopes.pathVisible(opts.callerScope, appDataDir(app))
    return visible ? app : undefined
  }
  // The availability guard, aliased so every refusal is thrown as-is: the
  // handler wraps it in its own try/catch and the message already carries
  // the refusal code. Called BEFORE anything is created (`ensureDataDir`,
  // `atomicWrite`'s mkdir): the write paths only ever run on the far side
  // of the guard, never on an unavailable or unknown root.
  const guard = (installed: InstalledApp, plane: AppDataPlane, mode: "read" | "write") =>
    assertAppDataAvailable(appRegistry, installed, { plane, mode })

  server.tool(
    "app_data_read",
    "Read an app-scoped data file (app-relative path). JSON paths return the " +
      "parsed value in `content`; everything else returns the raw text. Paths " +
      "resolve under the app's data dir (`dataDir`, default `<data root>/<encoded appId>`); " +
      "under the default layout a leading `data/` is accepted as the legacy " +
      "spelling, and while the app's data still lives under its source dir " +
      "(a pre-dataDir install) a file that only exists there is still found. " +
      "Path traversal outside either root is rejected, and so is a path onto " +
      "the reserved marker files (.agentproto-data-root.json / " +
      ".agentproto-app-data.json). An app whose data root is not the one the " +
      "host knows (a marker naming another root) is refused with " +
      "APP_DATA_UNAVAILABLE (the daemon's own default root may be served " +
      "unmarked for a pre-existing install); an initialized app whose data " +
      "dir or marker is gone with APP_DATA_MISSING; a suspect dir with " +
      "APP_DATA_CONFLICT.",
    { appId: z.string(), path: z.string().describe("App-relative path under the app's data dir.") },
    async input => {
      const installed = visibleApp(input.appId)
      if (!installed) return errorResult(`app_data_read: no installed app "${input.appId}".`)
      let target: string
      try {
        await guard(installed, "data", "read")
        assertNotReservedMarkerPath(input.path)
        const roots = await resolveAppDataRoots(installed)
        const policy = await readAppDataPolicy(installed)
        const declaredPath = roots.defaultLayout ? collapseLegacyDataPrefix(input.path) : input.path
        const entry = dataDictionaryEntryFor(policy.dictionary, declaredPath)
        if (entry?.durability === "secret") {
          return errorResult(
            `app_data_read: '${input.path}' is under the data-dictionary secret entry '${entry.path}' ` +
              `(APP_DATA_SECRET) — secret entries are never returned to an agent.`,
          )
        }
        target = (await locateAppDataPath(roots, input.path)).target
        refuseSecretRead(target)
      } catch (err) {
        return errorResult(`app_data_read: ${err instanceof Error ? err.message : String(err)}`)
      }
      const raw = await readTextMaybe(target)
      if (raw === undefined) return textResult({ appId: input.appId, path: input.path, exists: false })
      if (input.path.endsWith(".json")) {
        try {
          return textResult({ appId: input.appId, path: input.path, exists: true, content: JSON.parse(raw) })
        } catch {
          return textResult({ appId: input.appId, path: input.path, exists: true, content: raw })
        }
      }
      return textResult({ appId: input.appId, path: input.path, exists: true, content: raw })
    },
  )

  server.tool(
    "app_data_write",
    "Write an app-scoped data file (app-relative path), creating parent " +
      "directories as needed. `.json` paths are JSON-stringified (pretty); " +
      "other paths write the raw string passed as `content.text` (or a plain " +
      "string `content`). Atomic write (tmp + rename). New files land under " +
      "the app's data dir (`dataDir`, default `<data root>/<encoded appId>`); " +
      "while the app's data still lives under its source dir (a pre-dataDir " +
      "install) a file (or top-level folder) that already exists there is " +
      "updated in place. Path traversal outside either root is rejected, and " +
      "so is a path onto the reserved marker files. The first write on a " +
      "never-initialized app initializes its data dir (app marker written, " +
      "root recorded), adopting a pre-A4 dir that holds data but no marker; " +
      "an unavailable or unknown data root is refused with " +
      "APP_DATA_UNAVAILABLE and nothing is created on it.",
    {
      appId: z.string(),
      path: z.string().describe("App-relative path under the app's data dir."),
      content: z.unknown().describe("JSON value for `.json` paths, or `{ text }` / string for others."),
    },
    async input => {
      const installed = visibleApp(input.appId)
      if (!installed) return errorResult(`app_data_write: no installed app "${input.appId}".`)
      let target: string
      let targetRoot: string
      let warning: string | undefined
      try {
        await guard(installed, "data", "write")
        assertNotReservedMarkerPath(input.path)
        const roots = await resolveAppDataRoots(installed, { ensureDataDir: true })
        const policy = await readAppDataPolicy(installed)
        if (policy.dictionary !== undefined) {
          const declaredPath = roots.defaultLayout ? collapseLegacyDataPrefix(input.path) : input.path
          const entry = dataDictionaryEntryFor(policy.dictionary, declaredPath)
          if (entry === undefined) {
            const top = dataTopLevelName(declaredPath)
            const message =
              `'${input.path}' is not declared in the app's data dictionary ` +
              `(top-level entry '${top}' is missing from DATA.md).`
            if (policy.enforce === "strict") {
              return errorResult(`app_data_write: ${message} 'strict' enforcement refuses it (APP_DATA_UNDECLARED).`)
            }
            warning = `${message} 'warn' enforcement allows it.`
            console.warn(`app_data_write: ${input.appId}: ${warning}`)
          }
        }
        const located = await locateAppDataPath(roots, input.path)
        target = located.target
        targetRoot = located.root
      } catch (err) {
        return errorResult(`app_data_write: ${err instanceof Error ? err.message : String(err)}`)
      }
      let payload: string
      if (input.path.endsWith(".json")) {
        payload = JSON.stringify(input.content, null, 2)
      } else {
        const raw = input.content
        if (typeof raw === "string") payload = raw
        else if (
          raw !== null &&
          typeof raw === "object" &&
          typeof (raw as { text?: unknown }).text === "string"
        ) {
          payload = (raw as { text: string }).text
        } else {
          payload = JSON.stringify(raw)
        }
      }
      try {
        // A link may have appeared since the path was located: check again
        // before anything is created, and once more after the folders exist.
        await assertRealInside(targetRoot, target)
        refuseProtectedPath(target, { subtree: true })
        await mkdir(dirname(target), { recursive: true })
        await assertRealInside(targetRoot, target)
        await atomicWrite(target, payload)
        return textResult({
          appId: input.appId,
          path: input.path,
          size: Buffer.byteLength(payload, "utf8"),
          ...(warning !== undefined ? { warning } : {}),
        })
      } catch (err) {
        return errorResult(`app_data_write: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  )

  const appDataListSchema = z.object({
    appId: z.string(),
    dir: z.string().optional().describe("App-relative directory to list. Defaults to `.`."),
  })
  type AppDataListInput = z.infer<typeof appDataListSchema>

  type AppDataListEntry = { name: string; type: "file" | "directory"; size: number }

  registerBuiltinTool<AppDataListInput, AppDataListEntry[] | McpTextResult>(server, {
    id: "app_data_list",
    description: "List entries (name + type + size) under an app-relative directory " +
      "(default `.`, the app's data dir). A missing directory returns empty " +
      "entries, not an error. While the app's data still lives under its " +
      "source dir (a pre-dataDir install) and the same directory also exists " +
      "there, both views are merged, data dir entries winning on name " +
      "clashes; `.` lists the data dir only (or the source dir while no data " +
      "dir exists yet). The reserved marker files " +
      "(.agentproto-data-root.json / .agentproto-app-data.json) are listed, " +
      "not hidden - an operator can see that a root is marked. Path " +
      "traversal outside either root is rejected; an unavailable data root " +
      "is refused like any other data-plane read (APP_DATA_UNAVAILABLE).",
    inputSchema: appDataListSchema,
    handler: async (input) => {
      const installed = visibleApp(input.appId)
      if (!installed) return errorResult(`app_data_list: no installed app "${input.appId}".`)
      const relDir = input.dir ?? "."
      const dirs: string[] = []
      try {
        await guard(installed, "data", "read")
        const roots = await resolveAppDataRoots(installed)
        // `secret` entries are not returned to an agent. Listing the PARENT
        // still shows the entry's name (it ships in DATA.md), but listing the
        // secret subtree itself would enumerate its contents: refuse it.
        const policy = await readAppDataPolicy(installed)
        const declaredDir = roots.defaultLayout ? collapseLegacyDataPrefix(relDir) : relDir
        const secretEntry = dataDictionaryEntryFor(policy.dictionary, declaredDir)
        if (secretEntry?.durability === "secret") {
          return errorResult(
            `app_data_list: '${relDir}' is the data-dictionary secret entry '${secretEntry.path}' ` +
              `(APP_DATA_SECRET) — a secret subtree is never listed for an agent.`,
          )
        }
        const located = await locateAppDataPath(roots, relDir)
        const isRoot = located.target === roots.dataRoot || located.target === roots.legacyRoot
        dirs.push(located.target)
        if (!isRoot && located.sibling !== undefined) dirs.push(located.sibling)
      } catch (err) {
        return errorResult(`app_data_list: ${err instanceof Error ? err.message : String(err)}`)
      }
      const seen = new Map<string, { name: string; type: "file" | "directory"; size: number }>()
      for (const target of dirs) {
        let dirents: { name: string; isDirectory(): boolean }[]
        try {
          dirents = await readdir(target, { withFileTypes: true })
        } catch {
          continue
        }
        for (const d of dirents) {
          if (seen.has(d.name)) continue
          const isDirectory = d.isDirectory()
          let size = 0
          if (!isDirectory) {
            try {
              size = (await stat(join(target, d.name))).size
            } catch {
              size = 0
            }
          }
          seen.set(d.name, { name: d.name, type: isDirectory ? "directory" : "file", size })
        }
      }
      return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
    },
    transformers: [
      catchErrors(),
      paginated({
        project: (entry: AppDataListEntry) => entry,
        keyOf: e => e.name,
        defaultBody: (rows, listInput) => {
          const args = (listInput ?? {}) as { appId?: string; dir?: string }
          return { appId: args.appId, dir: args.dir ?? ".", entries: rows }
        },
      }),
    ],
  })

  server.tool(
    "app_data_migrate",
    "One-time import of legacy job-app data into the durable shape under the " +
      "app's data dir: `jobs/<jobId>.json` (normalized id/jobId/applyUrl), " +
      "`rankings/latest.json` (full ranked list) + per-job ranking " +
      "artifacts, `applications/<jobId>/{job.json,cv.json,cover.md}` from " +
      "matching `dossiers/*` folders, and `state.json`. The legacy inputs " +
      "(`ranked-jobs.json`, `dossiers/`) are read from wherever they resolve " +
      "— the app's source dir for pre-dataDir installs. Idempotent — " +
      "re-running after migration returns `alreadyMigrated` unless `force`.",
    {
      appId: z.string(),
      force: z.boolean().optional().describe("Re-run even if already migrated."),
    },
    async input => {
      const installed = visibleApp(input.appId)
      if (!installed) return errorResult(`app_data_migrate: no installed app "${input.appId}".`)
      let roots: AppDataRoots
      try {
        await guard(installed, "data", "write")
        roots = await resolveAppDataRoots(installed, { ensureDataDir: true })
      } catch (err) {
        return errorResult(`app_data_migrate: ${err instanceof Error ? err.message : String(err)}`)
      }
      const at = async (rel: string): Promise<string> => (await locateAppDataPath(roots, rel)).target

      const stateRel = "state.json"
      if (!input.force && (await readJsonMaybe(await at(stateRel))) !== undefined) {
        return textResult({ appId: input.appId, migrated: false, alreadyMigrated: true })
      }

      let jobs: LegacyRankedJob[] = []
      const rankedRaw = await readJsonMaybe(await at("ranked-jobs.json"))
      if (Array.isArray(rankedRaw)) jobs = rankedRaw as LegacyRankedJob[]

      const normalized = jobs
        .map(normalizeJob)
        .filter(j => typeof j.jobId === "string" && (j.jobId as string).length > 0)

      for (const job of normalized) {
        const id = job.jobId as string
        await writeJson(roots, `jobs/${id}.json`, job)
        await writeJson(roots, `rankings/${id}.json`, job)
      }
      await writeJson(roots, "rankings/latest.json", normalized)

      let folderNames: string[] = []
      try {
        folderNames = (await readdir(await at("dossiers"), { withFileTypes: true }))
          .filter(e => e.isDirectory())
          .map(e => e.name)
      } catch {
        folderNames = []
      }

      const matched = new Set<string>()
      const skippedFolders: string[] = []
      for (const name of folderNames) {
        const dossierDir = await at(join("dossiers", name))
        const jobId = await readDossierJobId(dossierDir)
        const targetJob = normalized.find(j => j.jobId === jobId)
        if (!jobId || !targetJob) {
          skippedFolders.push(name)
          continue
        }
        matched.add(jobId)
        await writeJson(roots, `applications/${jobId}/job.json`, targetJob)
        const cv = await readJsonMaybe(join(dossierDir, "cv.json"))
        if (cv !== undefined) await writeJson(roots, `applications/${jobId}/cv.json`, cv)
        const cover = await readTextMaybe(join(dossierDir, "cover.md"))
        if (cover !== undefined) await writeRaw(roots, `applications/${jobId}/cover.md`, cover)
      }

      const jobCount = normalized.length
      const dossierCount = matched.size
      await writeJson(roots, stateRel, {
        migratedAt: new Date().toISOString(),
        jobCount,
        dossierCount,
        skippedFolders,
      })

      return textResult({ appId: input.appId, migrated: true, jobCount, dossierCount, skippedFolders })
    },
  )

  // --- App state ledger (app-state.ts) -------------------------------------
  // `app_state_append` is NOT auto-granted to app agents: the /mcp factory
  // (index.ts) strips this name from any request carrying
  // `?callerSessionId=` — i.e. every daemon-spawned agent session — via the
  // same withToolExclusion plumbing as the role denyTools gate. The daemon
  // runner and UI actions (no caller session id) keep it. Reads are open.

  server.tool(
    APP_STATE_APPEND_TOOL_NAME,
    "Append one event to an installed app's append-only state ledger " +
      "(`<stateDir>/events.jsonl`, in the daemon's state dir). The envelope is zod-validated, " +
      "including the per-kind payload (gate-report needs `{ok, exitCode}`, " +
      "approval needs `{approved, who}`, blocked needs `{reason}`); `id` and " +
      "`ts` are daemon-assigned. Writes are single-line O_APPEND appends — " +
      "concurrent appends never interleave. An unavailable state root (a " +
      "foreign root marker; the daemon's own default state root may be " +
      "served unmarked for a pre-existing install) is refused with " +
      "APP_DATA_UNAVAILABLE and nothing is created on it. This is the daemon-owned state " +
      "plane: agents cannot call it (stripped from agent sessions at the " +
      "gateway), it is for the daemon runner and explicit UI actions — do " +
      "NOT list it in an app's `ui.tools` unless a human approval action " +
      "genuinely needs it.",
    {
      appId: z.string(),
      event: appStateEventInputSchema.describe(
        "Event envelope: { appRunId?, stage, item?, kind, by, payload }.",
      ),
    },
    async input => {
      const installed = visibleApp(input.appId)
      if (!installed) return errorResult(`app_state_append: no installed app "${input.appId}".`)
      try {
        await guard(installed, "state", "write")
        const stored = await appendAppStateEvent(installed, input.event as never)
        return textResult({ appId: input.appId, event: stored })
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err))
      }
    },
  )

  server.tool(
    "app_state_get",
    "Read an installed app's state ledger: the folded stage snapshot " +
      "(`foldAppStateEvents` — see app-state.ts for the reducer) plus the " +
      "last `tail` events (default 20). A missing ledger returns an empty " +
      "snapshot, not an error.",
    {
      appId: z.string(),
      tail: z.number().int().positive().optional().describe("How many trailing events to include. Default 20."),
    },
    async input => {
      const installed = visibleApp(input.appId)
      if (!installed) return errorResult(`app_state_get: no installed app "${input.appId}".`)
      try {
        await guard(installed, "state", "read")
      } catch (err) {
        return errorResult(`app_state_get: ${err instanceof Error ? err.message : String(err)}`)
      }
      const { events, malformedLines } = await readAppStateEvents(installed)
      const snapshot = await appStateSnapshot(installed)
      const tail = input.tail ?? 20
      return textResult({
        appId: input.appId,
        snapshot,
        events: events.slice(-tail),
        ...(malformedLines > 0 ? { malformedLines } : {}),
      })
    },
  )

  server.tool(
    "app_state_list",
    "List events from an installed app's state ledger in append order, " +
      "optionally filtered by `stage`, `item`, `kinds`, and/or `since` (ISO " +
      "timestamp — events at or after it), capped at `limit` (default 100).",
    {
      appId: z.string(),
      stage: z.string().optional(),
      item: z.string().optional(),
      kinds: z.array(z.enum(APP_STATE_KINDS)).optional(),
      since: z.string().optional().describe("ISO timestamp lower bound (inclusive)."),
      limit: z.number().int().positive().optional().describe("Max events returned. Default 100."),
    },
    async input => {
      const installed = visibleApp(input.appId)
      if (!installed) return errorResult(`app_state_list: no installed app "${input.appId}".`)
      try {
        await guard(installed, "state", "read")
      } catch (err) {
        return errorResult(`app_state_list: ${err instanceof Error ? err.message : String(err)}`)
      }
      const { events, malformedLines } = await readAppStateEvents(installed)
      const kinds = input.kinds !== undefined ? new Set<string>(input.kinds) : undefined
      const filtered: AppStateEvent[] = []
      const limit = input.limit ?? 100
      for (const e of events) {
        if (input.stage !== undefined && e.stage !== input.stage) continue
        if (input.item !== undefined && e.item !== input.item) continue
        if (kinds !== undefined && !kinds.has(e.kind)) continue
        if (input.since !== undefined && e.ts < input.since) continue
        filtered.push(e)
        if (filtered.length >= limit) break
      }
      return textResult({
        appId: input.appId,
        events: filtered,
        total: events.length,
        ...(malformedLines > 0 ? { malformedLines } : {}),
      })
    },
  )
}
