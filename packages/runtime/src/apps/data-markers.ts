/**
 * AIP-53 root and app data markers - the identity files that make a data
 * root recognizable, never assumed (see the amendment's "Root and app
 * markers" and "The availability guard" sections).
 *
 * Two marker files carry the identity:
 *
 * - `.agentproto-data-root.json` at the root - `{ id, createdAt }`. It is
 *   created only by an explicit operator command,
 *   `agentproto app data init-root <path>` (the CLI's `runAppData` verb);
 *   the daemon NEVER creates it by itself - not at install, not at boot, not
 *   on write. A root without its marker is not a data root yet.
 * - `.agentproto-app-data.json` in each app's data directory -
 *   `{ appId, rootId, createdAt }`, written by the host at the app's first
 *   initialization, once the root is available.
 *
 * A resolved data dir's root is the NEAREST ancestor carrying the root
 * marker, the data dir itself included: levels 1 to 3 of the data plan name
 * the app's directory itself, so an operator marks whatever holds it - the
 * dir, a shared folder, a whole volume - and level 4 (`<dataRoot>/<encoded
 * id>`) is simply the common case with the marker on the configured root.
 *
 * The markers are recognition, not security: any process with write access
 * to the volume can forge or overwrite one. What they buy is that accidental
 * and silent mix-ups - a volume mounted empty after a rename, a backup
 * restored onto the wrong root, an app dir copied by hand into another root -
 * surface as refusals (the availability guard, app-data.ts) instead of being
 * served as if nothing happened.
 *
 * The one deliberate exception is the daemon's OWN default root on its
 * internal disk (`~/.agentproto/app-data`, `~/.agentproto/app-state`): a
 * never-initialized app there is served in legacy mode even with no root
 * marker, so an install that predates the scheme keeps working. A configured
 * or recorded root keeps the strict marker requirement. The guard owns that
 * decision (app-data.ts); these primitives stay marker-only.
 *
 * This module is deliberately FREE OF ANY other `app-*` import: the registry
 * and the data plane both compose on top of it, and a shared dependency
 * between them would re-enter the tsup per-entry copy problem
 * (see app-data-location.ts's `Symbol.for` note). Marker files are tiny, so
 * the primitives are synchronous - they run on the daemon's guarded call
 * paths where a stat is already the norm (`dir-missing` checks).
 */

import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

/** The root marker's file name - `.agentproto-data-root.json` at the root. */
export const APP_DATA_ROOT_MARKER_FILE = ".agentproto-data-root.json"

/** The app marker's file name - `.agentproto-app-data.json` in the app's
 *  data directory. Both names are reserved from the `app_data_*` plane (see
 *  `assertNotReservedMarkerPath` in app-data.ts): the writers the plane
 *  allowlists must not be able to rewrite the facts that decide whether the
 *  plane is served at all. */
export const APP_DATA_MARKER_FILE = ".agentproto-app-data.json"

/** `{ id, createdAt }` - the content of a root marker. */
export interface DataRootMarker {
  id: string
  createdAt: string
}

/** `{ appId, rootId, createdAt }` - the content of an app marker. */
export interface AppDataMarker {
  appId: string
  rootId: string
  createdAt: string
}

function parseMarkerFile<T>(path: string, keys: readonly (keyof T)[]): T | undefined {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  for (const key of keys) {
    if (typeof rec[key as string] !== "string" || (rec[key as string] as string) === "") return undefined
  }
  return parsed as T
}

/** Read the root marker sitting AT `dir` (not its ancestors). Undefined when
 *  the file is missing or does not parse - both mean "not a data root". */
export function readDataRootMarkerAt(dir: string): DataRootMarker | undefined {
  return parseMarkerFile<DataRootMarker>(join(dir, APP_DATA_ROOT_MARKER_FILE), ["id", "createdAt"])
}

/** Read the app marker in an app's data directory. Undefined when missing or
 *  unparseable - the availability guard treats both as suspect. */
export function readAppDataMarkerAt(dataDir: string): AppDataMarker | undefined {
  return parseMarkerFile<AppDataMarker>(join(dataDir, APP_DATA_MARKER_FILE), ["appId", "rootId", "createdAt"])
}

/** Whether the app marker FILE exists in `dataDir` at all, whatever its
 *  content. Together with {@link readAppDataMarkerAt} this tells the three
 *  cases apart the read-mode guard needs: no file (a dir that was never
 *  initialized), an unreadable file (a suspect marker) and a parseable one. */
export function appMarkerFileExists(dataDir: string): boolean {
  try {
    statSync(join(dataDir, APP_DATA_MARKER_FILE))
    return true
  } catch {
    return false
  }
}

/** Write a marker file atomically (tmp + rename), creating the parent. */
function writeMarkerFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  // An unpredictable name, created exclusively: a link left at a guessable name is never followed.
  const tmp = `${path}.tmp.${randomBytes(8).toString("hex")}`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", flag: "wx" })
  renameSync(tmp, path)
}

/** Write the app marker into an app's data directory - the host's half of a
 *  first initialization, once the root is available. Never overwrites an
 *  existing marker (callers adopt or refuse before getting here). */
export function writeAppDataMarker(dataDir: string, appId: string, rootId: string): void {
  writeMarkerFile(join(dataDir, APP_DATA_MARKER_FILE), {
    appId,
    rootId,
    createdAt: new Date().toISOString(),
  } satisfies AppDataMarker)
}

/**
 * The root of a resolved data dir: the nearest ancestor carrying the root
 * marker, `startDir` itself included. Undefined when no ancestor up to the
 * filesystem root holds a parseable marker - an unknown root, which the
 * availability guard refuses exactly as it does an absent volume.
 */
export function findDataRootOf(startDir: string): { rootDir: string; marker: DataRootMarker } | undefined {
  let cur = resolve(startDir)
  for (;;) {
    const marker = readDataRootMarkerAt(cur)
    if (marker !== undefined) return { rootDir: cur, marker }
    const parent = dirname(cur)
    if (parent === cur) return undefined
    cur = parent
  }
}

/**
 * The operator command behind `agentproto app data init-root <path>`: mark
 * `path` as a data root by writing `.agentproto-data-root.json` there with a
 * fresh random id. Idempotent: a root that already carries a parseable
 * marker is returned as `created: false` with its existing identity - a
 * marker is never overwritten, since its `id` is what installed apps' records
 * compare against. The directory is created when missing; a path that exists
 * as a non-directory is refused. This is the ONLY writer of the root marker
 * in the codebase - the daemon never calls it (see the module doc).
 */
export function initDataRoot(path: string): {
  ok: true
  rootDir: string
  marker: DataRootMarker
  created: boolean
} | { ok: false; error: string } {
  const rootDir = resolve(path)
  try {
    mkdirSync(rootDir, { recursive: true })
  } catch (err) {
    return { ok: false, error: `could not create "${rootDir}": ${err instanceof Error ? err.message : String(err)}` }
  }
  if (existsSync(rootDir) && !statSync(rootDir).isDirectory()) {
    return { ok: false, error: `"${rootDir}" exists and is not a directory.` }
  }
  const existing = readDataRootMarkerAt(rootDir)
  if (existing !== undefined) {
    return { ok: true, rootDir, marker: existing, created: false }
  }
  const marker: DataRootMarker = { id: randomUUID(), createdAt: new Date().toISOString() }
  writeMarkerFile(join(rootDir, APP_DATA_ROOT_MARKER_FILE), marker)
  return { ok: true, rootDir, marker, created: true }
}

/** The three refusal codes of the availability guard (AIP-53 error table). */
export type AppDataAvailabilityCode = "APP_DATA_UNAVAILABLE" | "APP_DATA_MISSING" | "APP_DATA_CONFLICT"

/** Thrown by `assertAppDataAvailable` (app-data.ts). The message always
 *  carries the code first - MCP error results only travel the message, so
 *  the code must be in the text, not just on the property - and names the
 *  expected marker file and its path, so a refusal is actionable without a
 *  lookup. */
export class AppDataAvailabilityError extends Error {
  readonly code: AppDataAvailabilityCode
  constructor(code: AppDataAvailabilityCode, message: string) {
    super(`${code}: ${message}`)
    this.name = "AppDataAvailabilityError"
    this.code = code
  }
}

/** Refusal for a root no marker-bearing ancestor backs up. */
export function unavailableNoMarkerError(appId: string, dataDir: string, plane: "data" | "state"): AppDataAvailabilityError {
  return new AppDataAvailabilityError(
    "APP_DATA_UNAVAILABLE",
    `app "${appId}"'s data ${plane} resolves at "${dataDir}", and neither it nor any ancestor carries the root marker ` +
      `${APP_DATA_ROOT_MARKER_FILE} - the root was never initialized with 'agentproto app data init-root <path>', ` +
      "or the volume holding it is absent. Nothing was created; initialize the root (or remount it) and retry.",
  )
}

/** Refusal for a marker that names a different root than the one recorded. */
export function unavailableRootIdError(
  appId: string,
  rootDir: string,
  markerId: string,
  recordedId: string,
  plane: "data" | "state",
): AppDataAvailabilityError {
  return new AppDataAvailabilityError(
    "APP_DATA_UNAVAILABLE",
    `the ${plane} root marker at "${rootDir}" (${APP_DATA_ROOT_MARKER_FILE}) names root id "${markerId}", but ` +
      `app "${appId}" was initialized under root id "${recordedId}" - this is not the root that app's data lives on ` +
      "(a renamed volume recreated empty, a placeholder, or a different root mounted there). " +
      "Nothing was created; remount the right root or relocate the app's data.",
  )
}

/** Refusal for an initialized app whose data directory or app marker is gone. */
export function missingDataError(appId: string, dataDir: string): AppDataAvailabilityError {
  return new AppDataAvailabilityError(
    "APP_DATA_MISSING",
    `the data root is available, but initialized app "${appId}"'s data directory or its marker is missing - ` +
      `expected "${dataDir}" holding ${APP_DATA_MARKER_FILE}. An initialized app whose data vanished is an ` +
      "incident to report, not an empty folder to recreate: nothing was recreated. Restore the data into the " +
      "app's dir (markers included), or move it there deliberately.",
  )
}

/** Refusal for a suspect app marker (unreadable, foreign appId, foreign rootId). */
export function conflictMarkerError(appId: string, dataDir: string, detail: string): AppDataAvailabilityError {
  return new AppDataAvailabilityError(
    "APP_DATA_CONFLICT",
    `app "${appId}"'s data directory "${dataDir}" exists but its marker (${APP_DATA_MARKER_FILE}) ${detail} - ` +
      "the directory is suspect (another app's data, a dir copied by hand, a backup restored onto another root). " +
      "Nothing was overwritten, adopted or repaired.",
  )
}
