/**
 * Cold history fallback — the sessions the registry cannot hold.
 *
 * At boot the registry restores active and permanent rows and their lineage,
 * with a per-bucket cap on ordinary history (`history-snapshot.ts`). Rows
 * beyond that cap can still have an `index.json` sidecar and transcript, but
 * are invisible to
 * `session_list` / `session_search` / `conversation_read`, which answer only
 * from the in-memory map. On a busy host that cap is reached in ordinary use,
 * so "the session I ran last Tuesday" is a real row on disk that no tool can
 * return.
 *
 * This module is the read side of that gap: map the on-disk sidecar back into
 * a {@link SessionDescriptor} so the existing listers can serve it. Rules:
 *
 *  - NEVER overrides the live registry: callers drop any cold row whose id
 *    the registry already holds (a live row is authoritative).
 *  - marked `cold: true`, and terminal (`alive: false`) — the registry has no
 *    process for it, so a sidecar that still claims `running`/`starting` is
 *    stale (the same reclassification boot-load applies) and lands `killed`.
 *  - read from the store's cold catalog (`cold-catalog.ts`), one file, never
 *    one sidecar per session; the full scan runs once, to build it.
 *  - cached for {@link COLD_TTL_MS} per base dir, so a poll does not parse
 *    the catalog again.
 *
 * Pure apart from the explicit disk reads; the callers own scoping, filters
 * and pagination.
 */

import { existsSync, writeFileSync } from "node:fs"
import { stat } from "node:fs/promises"
import { join } from "node:path"

import { noteSessionGone, readColdCatalog, resetColdCatalogListing } from "./cold-catalog.js"
import {
  deriveIndexFromTranscript,
  deriveIndexFromTranscriptAsync,
  mapSessionIndexBatches,
  readSessionIndex,
  readSessionIndexAsync,
  type SessionIndexEntry,
} from "./index-store.js"
import { defaultTranscriptBaseDir } from "../transcripts/transcript-writer.js"
import { toList, type StringOrList } from "./list-filters.js"
import type { SessionDescriptor, SessionKind, SessionStatus, SessionsRegistry } from "./types.js"

/** How long one cold scan is reused before the store is re-read. */
export const COLD_TTL_MS = 30_000

const SESSION_KINDS: readonly string[] = ["terminal", "agent-cli", "command", "browser", "external"]
const TERMINAL_STATUSES: readonly string[] = ["exited", "killed", "error"]

/**
 * Map a sidecar entry (or a transcript-derived one) back to a descriptor.
 * Everything the sidecar knows is passed through; everything it cannot know
 * (a pid, liveness, queued prompts, in-flight flags) is deliberately absent
 * rather than guessed.
 */
export function sessionDescriptorFromIndexEntry(entry: SessionIndexEntry): SessionDescriptor {
  const kind: SessionKind = SESSION_KINDS.includes(entry.kind) ? (entry.kind as SessionKind) : "agent-cli"
  // A sidecar written while the session was alive says so — but the registry
  // not holding the row means no process backs it (same reasoning as
  // `loadHistorySnapshot`'s daemon-restart reclassification).
  const status: SessionStatus = TERMINAL_STATUSES.includes(entry.status)
    ? (entry.status as SessionStatus)
    : "killed"
  return {
    id: entry.id,
    kind,
    workspaceSlug: entry.workspaceSlug ?? "default",
    command: entry.title ?? entry.label ?? "",
    pid: null,
    status,
    alive: false,
    cold: true,
    startedAt: entry.startedAt,
    ...(entry.lastActivityAt !== undefined ? { lastActivityAt: entry.lastActivityAt } : {}),
    ...(entry.label !== undefined ? { label: entry.label } : {}),
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    ...(entry.renamedByUser !== undefined ? { renamedByUser: entry.renamedByUser } : {}),
    ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
    ...(entry.adapter !== undefined ? { adapterSlug: entry.adapter } : {}),
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
    ...(entry.depth !== undefined ? { depth: entry.depth } : {}),
    ...(entry.parentSessionId !== undefined ? { parentSessionId: entry.parentSessionId } : {}),
    ...(entry.turnsCompleted !== undefined ? { turnsCompleted: entry.turnsCompleted } : {}),
    ...(entry.costUsd !== undefined ? { costUsd: entry.costUsd } : {}),
    ...(entry.lastTurnReason !== undefined ? { lastTurnReason: entry.lastTurnReason } : {}),
    ...(entry.archived === true ? { archived: true } : {}),
    ...coldRestartFields(entry),
  }
}

/** The spawn settings the sidecar kept (see `SessionIndexRestartConfig`),
 *  back on descriptor fields so a cold restart re-applies them. */
function coldRestartFields(entry: SessionIndexEntry): Partial<SessionDescriptor> {
  const r = entry.restart
  if (!r) return {}
  const out: Record<string, unknown> = {}
  if (r.posture !== undefined) out.posture = r.posture
  if (r.effort !== undefined) out.effort = r.effort
  if (r.harness !== undefined) out.harness = r.harness
  if (r.contextProfile !== undefined) out.contextProfile = r.contextProfile
  if (r.contextContinuity !== undefined) out.contextContinuity = r.contextContinuity
  if (r.adapterSessionId !== undefined) out.adapterSessionId = r.adapterSessionId
  if (r.adapterConfigDir !== undefined) out.adapterConfigDir = r.adapterConfigDir
  if (r.accessProfile !== undefined) out.accessProfile = r.accessProfile
  if (r.auth !== undefined) out.auth = r.auth
  if (r.postureSource !== undefined) out.postureSource = r.postureSource
  if (r.postureCeiling !== undefined) out.postureCeiling = r.postureCeiling
  if (r.keepAlive === true) out.keepAlive = true
  if (r.commandSandbox !== undefined) out.commandSandbox = r.commandSandbox
  if (r.commandSandboxWrites !== undefined) out.commandSandboxWrites = r.commandSandboxWrites
  if (r.commandSandboxUnreadable !== undefined) out.commandSandboxUnreadable = [...r.commandSandboxUnreadable]
  if (r.permissionHold === true) out.permissionHold = true
  if (r.allowPromptFrom?.length) out.allowPromptFrom = [...r.allowPromptFrom]
  return out as Partial<SessionDescriptor>
}

/**
 * What a restart from the disk sidecar could NOT bring back, for the caller
 * to show. Mounts are never restored (their secret values are not on disk).
 * A sidecar written before the `restart` block existed has none of the spawn
 * settings, so they are all listed (billing included: the wallet the session
 * ran on is unknown, and the restart resolves the daemon's defaults). With the
 * block present, a field that is absent was never set on the session, so it is
 * not reported as lost.
 */
export function coldRestartMissing(entry: SessionIndexEntry | undefined): string[] {
  const missing: string[] = ["mcpServers (mount values are not stored on disk)"]
  if (entry?.restart === undefined) {
    missing.push(
      "access profile and auth mode (the daemon defaults apply)",
      "posture",
      "posture ceiling",
      "effort",
      "contextProfile",
      "contextContinuity",
      "keepAlive",
      "commandSandbox",
      "commandSandboxWrites",
      "commandSandboxUnreadable",
      "permissionHold",
      "allowPromptFrom",
    )
  }
  return missing
}

interface ColdCache {
  at: number
  baseDir: string
  rows: SessionDescriptor[]
  expiry: NodeJS.Timeout
}

let cache: ColdCache | undefined
const inFlight = new Map<string, Promise<SessionDescriptor[]>>()

/** Rows still retained in the scan cache, including after their read TTL. */
export function coldSessionCacheSize(): number {
  return cache?.rows.length ?? 0
}

function clearCachedRows(): void {
  if (cache) clearTimeout(cache.expiry)
  cache = undefined
}

/** Drop cached rows and prevent pending scans from repopulating the cache.
 *  The next read also lists the store again (a caller that deleted session
 *  directories resets it). */
export function resetColdSessionCache(): void {
  clearCachedRows()
  inFlight.clear()
  resetColdCatalogListing()
}

/** Coarse file clocks can stamp a write slightly before the record it holds. */
const FILE_CLOCK_SLACK_MS = 2_000

/**
 * Can a file with these stats hold a record written at or after `sinceMs`?
 *
 * The modification time alone cannot say: a copy or a restore puts the old one
 * back on a file that holds newer records. The change time (`ctime`) is set by
 * the filesystem on every write, copy and restore, and no program can set it
 * back, so the later of the two is never before the last record.
 */
export function mayHoldRecordsSince(file: { mtimeMs: number; ctimeMs: number }, sinceMs: number): boolean {
  return Math.max(file.mtimeMs, file.ctimeMs) + FILE_CLOCK_SLACK_MS >= sinceMs
}

/** Newest activity first; a stable sort keeps catalog order for ties. */
function compareActivity(a: SessionDescriptor, b: SessionDescriptor): number {
  return (b.lastActivityAt ?? b.startedAt).localeCompare(a.lastActivityAt ?? a.startedAt)
}

/**
 * The on-disk session rows, newest activity first, from the store's cold
 * catalog. Concurrent calls for a directory share a read; the latest cached
 * directory's rows are released {@link COLD_TTL_MS} after the read ENDS, so a
 * read slower than the TTL still serves the calls that follow it. Treat the
 * returned array as read-only.
 */
export function coldSessionRows(
  baseDir?: string,
  now: number = Date.now(),
): Promise<SessionDescriptor[]> {
  const dir = baseDir ?? defaultTranscriptBaseDir()
  if (cache && cache.baseDir === dir && now - cache.at < COLD_TTL_MS) return Promise.resolve(cache.rows)
  const pending = inFlight.get(dir)
  if (pending) return pending

  const startedAt = Date.now()
  const scan = readColdCatalog(dir, id => isForgottenSessionAsync(id, dir))
    .then(entries => {
      const rows = entries.map(sessionDescriptorFromIndexEntry).sort(compareActivity)
      if (inFlight.get(dir) === scan) {
        clearCachedRows()
        const expiry = setTimeout(clearCachedRows, COLD_TTL_MS)
        expiry.unref()
        cache = { at: now + (Date.now() - startedAt), baseDir: dir, rows, expiry }
      }
      return rows
    })
    .finally(() => {
      if (inFlight.get(dir) === scan) inFlight.delete(dir)
    })
  inFlight.set(dir, scan)
  return scan
}

/** Drop the rows the registry says it can no longer open. */
async function keepVisible(
  registry: Pick<SessionsRegistry, "get" | "hasSessionForHistory">,
  rows: readonly SessionDescriptor[],
): Promise<SessionDescriptor[]> {
  const visible = await mapSessionIndexBatches(rows, async row =>
    registry.hasSessionForHistory?.(row.id) ?? registry.get(row.id) !== undefined,
  )
  return rows.filter((_, i) => visible[i])
}

/** The on-disk rows of `ids` only: one sidecar read each, never the store scan. */
export async function coldSessionRowsById(ids: readonly string[], baseDir: string): Promise<SessionDescriptor[]> {
  const entries = await mapSessionIndexBatches(ids, async id => {
    if (!isSafeSessionDirName(id) || await isForgottenSessionAsync(id, baseDir)) return undefined
    const entry = (await readSessionIndexAsync(id, baseDir)) ?? await deriveIndexFromTranscriptAsync(id, baseDir)
    return entry?.id === id ? entry : undefined
  })
  return entries.filter(entry => entry !== undefined).map(sessionDescriptorFromIndexEntry)
}

/**
 * Prefer complete snapshot records over transcript summaries for the same id.
 * With `ids`, only those sessions are returned and only their own files are
 * read: the scan costs tens of seconds on a store of 100k sessions, and a
 * caller naming its sessions needs none of the others.
 *
 * With `matches`, only the rows it accepts are returned. Pass it rather than
 * filtering the result: each disk row returned costs one more sidecar read,
 * the check that the registry can still open it.
 */
export async function listSessionHistory(
  registry: Pick<SessionsRegistry, "get" | "hasSessionForHistory" | "list" | "transcriptBaseDir">,
  ids?: StringOrList,
  matches: (row: SessionDescriptor) => boolean = () => true,
): Promise<SessionDescriptor[]> {
  const wanted = new Set(toList(ids))
  if (wanted.size > 0) {
    const held = registry.list({ includeArchived: true, includeCold: true }).filter(row => wanted.has(row.id))
    for (const row of held) wanted.delete(row.id)
    const disk = await coldSessionRowsById([...wanted], registry.transcriptBaseDir)
    return [...held.filter(matches), ...await keepVisible(registry, disk.filter(matches))]
  }
  const cold = await keepVisible(registry, (await coldSessionRows(registry.transcriptBaseDir)).filter(matches))
  const rows = new Map(cold.map(row => [row.id, row]))
  for (const row of registry.list({ includeArchived: true, includeCold: true })) {
    // The registry's row is authoritative: when it does not match, a sidecar that does is stale.
    if (matches(row)) rows.set(row.id, row)
    else rows.delete(row.id)
  }
  return [...rows.values()]
}

/**
 * Is `id` a plain directory name under the transcript base dir? Session ids
 * are minted as `sess_<8hex>` (or legacy shapes) — never separators, never
 * `.`/`..`. Callers of {@link coldSessionDescriptor} pass USER input
 * (`conversation_read` / `session_recap`'s `idOrName`), and the id becomes
 * half of a `join(baseDir, id, …)` path, so this is the disk-side
 * membership check the registry's `findByIdOrName` is for the in-memory
 * map: reject path-like values BEFORE they reach the filesystem.
 */
function isSafeSessionDirName(id: string): boolean {
  if (id.length === 0 || id.length > 200) return false
  if (id === "." || id === "..") return false
  if (id.includes("/") || id.includes("\\") || id.includes("\0")) return false
  return true
}

function forgottenPath(id: string, baseDir?: string): string {
  return join(baseDir ?? defaultTranscriptBaseDir(), id, ".forgotten")
}

export function isForgottenSession(id: string, baseDir?: string): boolean {
  return isSafeSessionDirName(id) && existsSync(forgottenPath(id, baseDir))
}

/** {@link isForgottenSession} over `fs/promises`, for a caller walking a window
 *  of thousands of sessions (the usage rollup's disk-only rows): the sync
 *  version blocks the event loop once per session, the async one joins the
 *  same bounded pool as the sidecar reads it runs beside. */
export async function isForgottenSessionAsync(id: string, baseDir?: string): Promise<boolean> {
  if (!isSafeSessionDirName(id)) return false
  try {
    await stat(forgottenPath(id, baseDir))
    return true
  } catch {
    return false
  }
}

/** Suppress discovery while preserving the transcript for direct file access. */
export function markSessionForgotten(id: string, baseDir: string): void {
  if (!isSafeSessionDirName(id)) return
  try {
    writeFileSync(forgottenPath(id, baseDir), "", { flag: "wx" })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // A session without a transcript directory cannot be rediscovered.
    if (code !== "EEXIST" && code !== "ENOENT") throw error
  }
  noteSessionGone(id, baseDir)
  clearCachedRows()
  inFlight.clear()
}

/**
 * One cold session by id — the `conversation_read` rescue path. Targeted
 * (one sidecar read, or one bounded transcript tail when the sidecar is
 * missing), never the full scan. Path-like ids (`../x`) are rejected: the
 * input is caller-supplied and becomes a path segment.
 */
/** The raw sidecar of one cold session (same id-safety rule as below). */
export function coldSessionIndexEntry(idOrName: string, baseDir?: string): SessionIndexEntry | undefined {
  if (!isSafeSessionDirName(idOrName) || isForgottenSession(idOrName, baseDir)) return undefined
  return readSessionIndex(idOrName, baseDir)
}

export function coldSessionDescriptor(
  idOrName: string,
  baseDir?: string,
): SessionDescriptor | undefined {
  if (!isSafeSessionDirName(idOrName) || isForgottenSession(idOrName, baseDir)) return undefined
  const entry = readSessionIndex(idOrName, baseDir) ?? deriveIndexFromTranscript(idOrName, baseDir)
  return entry?.id === idOrName ? sessionDescriptorFromIndexEntry(entry) : undefined
}

/** The same disk membership check as {@link coldSessionDescriptor}, without
 *  a synchronous sidecar read or transcript tail. */
export async function hasColdSession(id: string, baseDir: string): Promise<boolean> {
  if (!isSafeSessionDirName(id) || await isForgottenSessionAsync(id, baseDir)) return false
  const entry = (await readSessionIndexAsync(id, baseDir)) ?? await deriveIndexFromTranscriptAsync(id, baseDir)
  return entry?.id === id
}
