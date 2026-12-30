/**
 * The cold catalog: one file that lists every session of a store, so a lookup
 * over past sessions reads one file instead of one sidecar per session.
 *
 * A store keeps one directory per session ever run. Reading every directory's
 * `index.json` costs tens of seconds once the store holds six figures of them,
 * on every cold lookup, and the cache in front of it lasts 30 s. The catalog
 * is `<store>/.session-catalog.jsonl`: one line per sidecar state worth
 * keeping, the last line of an id wins, and `{"id":…,"gone":true}` drops one.
 *
 * Kept up to date by:
 *  - the registry's sidecar writes ({@link writeSessionIndexAndCatalog}), with
 *    a per-session throttle on the fields that change during a turn, and the
 *    boot backfill's ({@link backfillSessionIndexesAndCatalog});
 *  - {@link noteSessionGone} when a session is forgotten;
 *  - a reconcile against the directory listing, paid only when the store's
 *    directory itself changed (a session created or deleted by any process),
 *    which also catches a session that never got a sidecar. A forgotten
 *    directory is recorded as dropped; an empty one is only remembered by
 *    this process, so it is read again after a reset or a restart.
 *
 * Built once, from the full scan, when the file is missing. Rewritten without
 * its superseded lines once they outnumber the live ones.
 *
 * Nothing is cached here: the caller (`coldSessionRows`) owns the row cache
 * and its TTL, so the memory bound is the one that cache already has.
 */

import { closeSync, constants, createReadStream, openSync, writeSync } from "node:fs"
import { open, readdir, rename, stat, unlink } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"

import {
  backfillSessionIndexesAsync,
  deriveIndexFromTranscriptAsync,
  mapSessionIndexBatches,
  readAllSessionIndexesAsync,
  readSessionIndexAsync,
  writeSessionIndex,
  type BackfillOptions,
  type SessionIndexEntry,
} from "./index-store.js"

/** The catalog's file name, inside the store directory. Not a directory, so
 *  every store walk (they keep directories only) skips it. */
export const COLD_CATALOG_FILE = ".session-catalog.jsonl"

/** A sidecar state without the transcript text the lookups never read. */
export type CatalogEntry = Omit<SessionIndexEntry, "lastUserPrompt" | "lastOutputText">

/** How long a running session's activity fields may lag in the catalog. A
 *  live row always wins over its catalog line, so this only shows when the
 *  daemon stops without writing the session's last state. */
export const CATALOG_ACTIVITY_REFRESH_MS = 5 * 60_000

/** Sessions whose last appended line is remembered, to skip identical ones. */
const NOTED_CAP = 4_096

/** Superseded lines tolerated before the file is rewritten. */
const COMPACT_SLACK_LINES = 1_024

const TERMINAL_STATUSES: readonly string[] = ["exited", "killed", "error"]

interface StoreState {
  /** A build or a rewrite of the file in flight. */
  writing?: Promise<void>
  /** Lines noted while `writing`: appended again once the new file is in place. */
  pending: string[]
  /** The store directory's mtime when it was last listed. */
  listedMtimeMs?: number
  /** Directories that held no session when listed, not to read again. */
  empty: Set<string>
  /** Last line appended per session (bounded), and when. */
  noted: Map<string, { entry: CatalogEntry; line: string; steady: string; at: number }>
}

const states = new Map<string, StoreState>()

function stateOf(baseDir: string): StoreState {
  let state = states.get(baseDir)
  if (!state) {
    state = { pending: [], empty: new Set(), noted: new Map() }
    states.set(baseDir, state)
  }
  return state
}

/** Forget what was learned from listing the stores: the next read lists them
 *  again. Called when something deleted session directories. */
export function resetColdCatalogListing(): void {
  for (const state of states.values()) {
    state.listedMtimeMs = undefined
    state.empty.clear()
  }
}

export function coldCatalogPath(baseDir: string): string {
  return join(baseDir, COLD_CATALOG_FILE)
}

export function catalogEntryOf(entry: SessionIndexEntry): CatalogEntry {
  const { lastUserPrompt: _prompt, lastOutputText: _output, ...rest } = entry
  return rest
}

/** The line minus the fields a running turn keeps moving. */
function steadyPart(entry: CatalogEntry): string {
  const { lastActivityAt: _a, turnsCompleted: _t, costUsd: _c, lastTurnReason: _r, ...rest } = entry
  return JSON.stringify(rest)
}

/** Append to an existing catalog only: a missing one is built from the
 *  sidecars, which are already up to date. */
function appendLine(baseDir: string, line: string): void {
  const state = stateOf(baseDir)
  // The writer appends it once the new file is in place.
  if (state.writing) {
    state.pending.push(line)
    return
  }
  let fd: number
  try {
    fd = openSync(coldCatalogPath(baseDir), constants.O_WRONLY | constants.O_APPEND)
  } catch {
    return
  }
  try {
    // Leading newline: a line torn by a crash never swallows the next one.
    writeSync(fd, "\n" + line)
  } catch {
    // best-effort, like the sidecar write itself
  } finally {
    closeSync(fd)
  }
}

/**
 * Record a sidecar state in the catalog. Skips a line identical to the last
 * one, and, while the session runs, a line that only moves its activity fields
 * within {@link CATALOG_ACTIVITY_REFRESH_MS}: the registry writes a running
 * session's sidecar every few hundred milliseconds.
 */
export function noteSessionIndex(entry: SessionIndexEntry, baseDir: string, now: number = Date.now()): void {
  const compact = catalogEntryOf(entry)
  const line = JSON.stringify(compact)
  const steady = steadyPart(compact)
  const state = stateOf(baseDir)
  const last = state.noted.get(entry.id)
  if (last?.line === line) return
  const running = !TERMINAL_STATUSES.includes(entry.status)
  if (running && last && last.steady === steady && now - last.at < CATALOG_ACTIVITY_REFRESH_MS) return
  appendLine(baseDir, line)
  state.noted.delete(entry.id)
  state.noted.set(entry.id, { entry: compact, line, steady, at: now })
  if (state.noted.size > NOTED_CAP) state.noted.delete(state.noted.keys().next().value!)
}

/** Drop a session from the catalog (forgotten, or its directory removed). */
export function noteSessionGone(id: string, baseDir: string): void {
  appendLine(baseDir, JSON.stringify({ id, gone: true }))
  stateOf(baseDir).noted.delete(id)
}

/** The registry's sidecar write, recorded in the catalog as well. */
export function writeSessionIndexAndCatalog(entry: SessionIndexEntry, baseDir: string): void {
  writeSessionIndex(entry, baseDir)
  noteSessionIndex(entry, baseDir)
}

/** The boot backfill, with every sidecar it writes recorded in the catalog:
 *  a session catalogued from its transcript alone gets its full entry. */
export function backfillSessionIndexesAndCatalog(
  baseDir: string,
  opts?: Omit<BackfillOptions, "onWrite">,
): Promise<{ scanned: number; created: number; skipped: number }> {
  return backfillSessionIndexesAsync(baseDir, { ...opts, onWrite: entry => noteSessionIndex(entry, baseDir) })
}

function parseLine(line: string): { id: string; entry?: CatalogEntry } | undefined {
  if (line.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isLine(parsed)) return undefined
  return "gone" in parsed ? { id: parsed.id } : { id: parsed.id, entry: parsed }
}

/** A catalog line: a drop, or an entry with the fields every reader relies on. */
function isLine(value: unknown): value is CatalogEntry | { id: string; gone: true } {
  if (typeof value !== "object" || value === null) return false
  if (!("id" in value) || typeof value.id !== "string" || value.id.length === 0) return false
  if ("gone" in value) return value.gone === true
  return "startedAt" in value && typeof value.startedAt === "string"
}

/** Lines per write while a catalog file is rewritten. */
const WRITE_CHUNK_LINES = 1_000

async function writeCatalogFile(baseDir: string, entries: Iterable<CatalogEntry | { id: string; gone: true }>): Promise<void> {
  const path = coldCatalogPath(baseDir)
  const tmp = `${path}.${process.pid}.tmp`
  const file = await open(tmp, "w")
  try {
    try {
      let chunk: string[] = []
      for (const entry of entries) {
        chunk.push(JSON.stringify(entry))
        if (chunk.length >= WRITE_CHUNK_LINES) {
          await file.write(chunk.join("\n") + "\n")
          chunk = []
        }
      }
      if (chunk.length > 0) await file.write(chunk.join("\n"))
    } finally {
      await file.close()
    }
    await rename(tmp, path)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

/** Run `write` as the store's one writer, then replay the lines noted meanwhile. */
async function asWriter(baseDir: string, write: () => Promise<void>): Promise<void> {
  const state = stateOf(baseDir)
  while (state.writing) await state.writing
  const run = (async () => {
    try {
      await write()
    } finally {
      const pending = state.pending.splice(0)
      state.writing = undefined
      for (const line of pending) appendLine(baseDir, line)
    }
  })()
  state.writing = run
  await run.catch(() => undefined)
}

/** The full scan, once: every sidecar (or transcript tail) not forgotten. */
async function buildCatalog(
  baseDir: string,
  isForgotten: (id: string) => Promise<boolean>,
): Promise<CatalogEntry[] | undefined> {
  const state = stateOf(baseDir)
  let built: CatalogEntry[] | undefined
  await asWriter(baseDir, async () => {
    const listed = await stat(baseDir).catch(() => undefined)
    if (!listed?.isDirectory()) return
    // Another caller built it while this one waited for the writer slot.
    if (await stat(coldCatalogPath(baseDir)).then(() => true, () => false)) return
    const forgotten: Array<{ id: string; gone: true }> = []
    built = await readAllSessionIndexesAsync(baseDir, async entry => {
      if (!await isForgotten(entry.id)) return true
      forgotten.push({ id: entry.id, gone: true })
      return false
    }, catalogEntryOf)
    // The rows are sorted newest first; written in that order, a read keeps it for ties.
    await writeCatalogFile(baseDir, [...built, ...forgotten]).catch(() => undefined)
    state.listedMtimeMs = listed.mtimeMs
  })
  return built
}

/** Last line wins per id; `null` marks a session dropped from the catalog.
 *  `undefined` when there is no catalog file; throws when it cannot be read. */
async function readCatalogFile(baseDir: string): Promise<{ rows: Map<string, CatalogEntry | null>; lines: number } | undefined> {
  const rows = new Map<string, CatalogEntry | null>()
  let lines = 0
  const input = createReadStream(coldCatalogPath(baseDir), { encoding: "utf8" })
  try {
    const reader = createInterface({ input, crlfDelay: Infinity })
    for await (const line of reader) {
      const parsed = parseLine(line)
      if (!parsed) continue
      lines++
      rows.set(parsed.id, parsed.entry ?? null)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  } finally {
    input.destroy()
  }
  return { rows, lines }
}

/**
 * Bring the catalog in line with the directory listing when the store's
 * directory changed since it was last listed: read the sessions it does not
 * know (one sidecar each), drop the ones whose directory is gone.
 */
async function reconcile(
  baseDir: string,
  rows: Map<string, CatalogEntry | null>,
  isForgotten: (id: string) => Promise<boolean>,
): Promise<Set<string> | undefined> {
  const state = stateOf(baseDir)
  const listed = await stat(baseDir).catch(() => undefined)
  if (!listed || listed.mtimeMs === state.listedMtimeMs) return undefined
  let names: string[]
  try {
    names = (await readdir(baseDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
  } catch {
    return undefined
  }
  const present = new Set(names)
  const unknown = names.filter(id => !rows.has(id) && !state.empty.has(id))
  const found = await mapSessionIndexBatches(unknown, async id => {
    if (await isForgotten(id)) return "forgotten" as const
    return (await readSessionIndexAsync(id, baseDir)) ?? await deriveIndexFromTranscriptAsync(id, baseDir)
  })
  unknown.forEach((id, i) => {
    // Noted by this process while the read ran: that line is newer than the
    // read, and already in the file.
    const noted = state.noted.get(id)
    if (noted) {
      rows.set(id, noted.entry)
      return
    }
    const entry = found[i]
    if (entry === "forgotten") {
      rows.set(id, null)
      appendLine(baseDir, JSON.stringify({ id, gone: true }))
    } else if (entry?.id === id) {
      const compact = catalogEntryOf(entry)
      rows.set(id, compact)
      appendLine(baseDir, JSON.stringify(compact))
    } else {
      // Nothing yet. A sidecar this process writes for it is noted directly;
      // one written by another process is read by the first listing after a
      // reset or a restart. Not re-read on every listing: on a large store
      // that would grow with the number of empty directories again.
      state.empty.add(id)
    }
  })
  for (const [id, entry] of rows) {
    if (entry && !present.has(id)) {
      rows.set(id, null)
      noteSessionGone(id, baseDir)
    }
  }
  for (const id of state.empty) if (!present.has(id)) state.empty.delete(id)
  state.listedMtimeMs = listed.mtimeMs
  return present
}

/** Rewrite the file with one line per session once superseded lines
 *  outnumber the sessions it names (and the slack). The file is read again inside the
 *  writer slot, so a line appended since the caller's read is not lost. */
async function compactIfNeeded(
  baseDir: string,
  sessions: number,
  lines: number,
  present: ReadonlySet<string> | undefined,
): Promise<void> {
  if (lines <= sessions * 2 || lines <= sessions + COMPACT_SLACK_LINES) return
  await asWriter(baseDir, async () => {
    const fresh = await readCatalogFile(baseDir)
    if (!fresh) return
    const kept: Array<CatalogEntry | { id: string; gone: true }> = []
    for (const [id, entry] of fresh.rows) {
      if (entry) kept.push(entry)
      // A drop is kept while its directory may still exist (a forgotten session).
      else if (!present || present.has(id)) kept.push({ id, gone: true })
    }
    await writeCatalogFile(baseDir, kept)
  })
}

/**
 * Every catalogued session of the store, in catalog order (newest activity
 * first for the rows of the build, then in the order they were recorded).
 * Builds the catalog when the file is missing; a store directory that does
 * not exist has no session.
 */
export async function readColdCatalog(
  baseDir: string,
  isForgotten: (id: string) => Promise<boolean>,
): Promise<CatalogEntry[]> {
  const state = stateOf(baseDir)
  while (state.writing) await state.writing
  let file: Awaited<ReturnType<typeof readCatalogFile>>
  try {
    file = await readCatalogFile(baseDir)
    if (!file) {
      const built = await buildCatalog(baseDir, isForgotten)
      if (built) return built
      file = await readCatalogFile(baseDir)
    }
  } catch {
    // An unreadable catalog (a disk error) answers nothing this time, rather
    // than falling back to reading every directory of the same disk.
    return []
  }
  if (!file) return []
  const present = await reconcile(baseDir, file.rows, isForgotten)
  await compactIfNeeded(baseDir, file.rows.size, file.lines, present)
  const out: CatalogEntry[] = []
  for (const entry of file.rows.values()) if (entry) out.push(entry)
  return out
}
