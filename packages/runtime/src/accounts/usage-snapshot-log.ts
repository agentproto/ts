/**
 * Reader for durable `kind: "usage_snapshot"` transcript records —
 * mirrors `tool-call-log.ts` / `command-log.ts`.
 *
 * Snapshots are WRITTEN by `transcript-writer.ts`'s `recordUsageSnapshot`
 * (every turn-end and at exit, via the buffered per-session append stream) —
 * this module only reads them back. It converges on the same per-id path an
 * agent-cli session's structured transcript uses
 * (`sessionEventsPath(sessionId, baseDir)`), keeps only the `usage_snapshot`
 * lines, and projects each to a `UsageSnapshotRecord` (the pure rollup module's
 * input shape).
 *
 * Streamed, never read whole: a transcript can be hundreds of MB, and
 * `collectSessionSnapshots` reads every agent-cli session's. Reading each one
 * into a single string and `JSON.parse`-ing every line made one rollup cost
 * the sum of the transcripts in heap (E99). A line that does not mention
 * `usage_snapshot` is skipped before any parse.
 *
 * Incremental per session: the parsed projection is cached keyed by the
 * transcript path, together with the byte offset already consumed and any
 * trailing newline-less fragment. A later rollup stats each file and reads
 * ONLY the appended tail — a session whose transcript has not grown costs one
 * `stat` and no disk read at all (the rollup used to re-stream every transcript
 * in the window on every call, 50 s on 24 h). The cache is invalidated when the
 * file is replaced (dev/ino), shrunk/truncated, or rewritten in place at the
 * same size (mtime/ctime change); a freshly appended snapshot is therefore
 * visible to the very next rollup. A per-path lock keeps concurrent rollups
 * from reading the same tail twice.
 *
 * The cache is also persisted, versioned, to
 * `<transcriptBaseDir>/.usage-snapshot-cache.json` (atomic tmp+rename), so a
 * daemon restarted nightly does not have to re-read every unchanged transcript
 * on the first rollup: a cold process loads the file and
 * still validates each entry against the live `stat` before trusting it
 * (same dev/ino/size/mtime/ctime checks). A missing, corrupt or
 * version-mismatched file simply falls back to a full read.
 *
 * Bounded: the cache is an LRU of at most `USAGE_SNAPSHOT_CACHE_MAX_ENTRIES`
 * transcripts (a read moves its entry to the newest end, an insert past the
 * cap drops the least recently read), and a persisted file loads only its
 * most recently modified entries up to the same cap. Without it the cache held
 * one entry per agent-cli transcript ever read: 49 112 entries, 361 MB on a
 * daemon with 85 000 session dirs (2026-12-21). An evicted transcript is only
 * re-read from zero the next time a rollup needs it.
 *
 * "Absence is not an error", same convention as `readCommandLogEntry` /
 * `readToolCallRecords`: a missing/unreadable file returns `[]`, a read that
 * fails mid-stream returns the records parsed so far, and a single malformed
 * line is skipped rather than aborting the read.
 */

import { randomBytes } from "node:crypto"
import { mkdir, open, readFile, rename, stat, unlink, writeFile, type FileHandle } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { defaultTranscriptBaseDir, sessionEventsPath } from "../transcripts/transcript-writer.js"
import type { UsageSnapshotRecord } from "./usage-rollup.js"

/** Bytes per read when consuming a new tail. */
const READ_CHUNK_BYTES = 1024 * 1024
/** ASCII needle present on every `usage_snapshot` line. */
const USAGE_SNAPSHOT_BYTES = Buffer.from("usage_snapshot")
/** File (inside the transcript base dir) holding the persisted entry cache. */
export const USAGE_SNAPSHOT_CACHE_FILE = ".usage-snapshot-cache.json"
/** Bump when the persisted entry shape or projection changes.
 *  v3: activity (`turns`, `toolCalls`, `durationMs`) and context
 *  (`contextSize`, `contextUsed`) counters survive the projection. */
const CACHE_VERSION = 3
/** Coalesce direct-reader writes; a long-lived daemon keeps the file warm. */
const PERSIST_DEBOUNCE_MS = 150
/** Ignore an absurd persisted file rather than loading it into heap. The file
 *  is read whole and parsed on the first rollup, so this bounds the transient
 *  heap (about the file size, twice over while parsing); a store whose entries
 *  outgrow it is neither written nor loaded, and every transcript is re-read. */
const MAX_PERSISTED_CACHE_BYTES = 128 * 1024 * 1024
/** Prefix sample kept to reject a replaced file that happens to reuse the
 *  inode and grew past the cached offset. */
const FINGERPRINT_BYTES = 64
/** Default LRU cap on cached transcripts: covers a 7-day window of a busy
 *  host (about 9 000 transcripts touched) at a few KB per entry. */
export const USAGE_SNAPSHOT_CACHE_MAX_ENTRIES = 10_000
let maxEntries = USAGE_SNAPSHOT_CACHE_MAX_ENTRIES
/** Shared zero-length buffer: never written to, so entries can share it. */
const EMPTY = Buffer.alloc(0)

/**
 * Copy `src` into a buffer that owns exactly its bytes. A small
 * `Buffer.from` / `Buffer.concat` is carved out of Node's shared pool slab
 * (`Buffer.poolSize`, 64 KiB on Node 24), and the slab stays alive as long as
 * any slice of it does. Each cache entry keeps three such slices (`head`,
 * `tail`, `pending`) for the process lifetime, one entry per transcript ever
 * read: on 2026-12-21 the daemon's 49 112 entries pinned 1 910 slabs, 125 MB,
 * for well under 10 MB of actual bytes.
 */
function ownedBytes(src: Uint8Array): Buffer {
  if (src.length === 0) return EMPTY
  const out = Buffer.allocUnsafeSlow(src.length)
  out.set(src)
  return out
}

interface SnapshotFileCache {
  dev: number
  ino: number
  /** File size last observed (bytes `[0, readSize)` were consumed). */
  readSize: number
  /** Bytes not yet terminated by a newline (the trailing partial line). */
  pending: Buffer
  /** Parsed records from the newline-terminated lines only. */
  records: UsageSnapshotRecord[]
  /** Last observed mtime, to catch an in-place rewrite of identical size. */
  mtimeMs: number
  /** Last observed ctime; a same-size rewrite bumps it even if mtime is forged. */
  ctimeMs: number
  /** First bytes of the consumed prefix (identity sample for persisted reuse). */
  head: Buffer
  /** Last bytes of the consumed prefix (identity sample for persisted reuse). */
  tail: Buffer
  /** True for an entry freshly loaded from disk: verifies the prefix sample
   *  before trusting an appended tail from a possibly replaced file. */
  fromDisk?: boolean
}

interface PersistedSnapshotEntry {
  dev: number
  ino: number
  readSize: number
  mtimeMs: number
  ctimeMs: number
  /** Base64 of `pending` (the unterminated trailing line, if any). */
  pending: string
  /** Base64 identity samples of `[0, readSize)`. */
  head: string
  tail: string
  records: UsageSnapshotRecord[]
}

interface PersistedCacheFile {
  version: number
  entries: Record<string, PersistedSnapshotEntry>
}

const cache = new Map<string, SnapshotFileCache>()
const pathLocks = new Map<string, Promise<void>>()
const loadedBaseDirs = new Set<string>()
const loadPromises = new Map<string, Promise<void>>()
const dirtyBaseDirs = new Set<string>()
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
const persistChains = new Map<string, Promise<void>>()

/** Drop the in-memory incremental cache. The persisted cache on disk is NOT
 *  deleted, so the next read in this process behaves like a fresh process:
 *  it reloads the persisted entries (and validates each against its file).
 *  Tests, and a caller that just rewrote or deleted the store. */
export function resetUsageSnapshotCache(): void {
  cache.clear()
  loadedBaseDirs.clear()
  loadPromises.clear()
  dirtyBaseDirs.clear()
  for (const timer of persistTimers.values()) clearTimeout(timer)
  persistTimers.clear()
}

/** Override the LRU cap (tests); `undefined` restores the default. Applies to
 *  the next insert or load. */
export function setUsageSnapshotCacheMaxEntries(limit?: number): void {
  maxEntries = limit === undefined ? USAGE_SNAPSHOT_CACHE_MAX_ENTRIES : Math.max(1, Math.floor(limit))
}

/** Mark `path` most recently used, then drop the least recently used entries
 *  past the cap. An eviction changes the persisted set, so it marks the base
 *  dir dirty. */
function touchEntry(path: string, entry: SnapshotFileCache, base: string): void {
  cache.delete(path)
  cache.set(path, entry)
  let evicted = false
  for (const oldest of cache.keys()) {
    if (cache.size <= maxEntries) break
    if (oldest === path) continue
    cache.delete(oldest)
    evicted = true
  }
  if (evicted) markCacheDirty(base)
}

/** Size of the in-memory cache: entries, parsed records, and the bytes of the
 *  distinct memory blocks its buffers keep alive (diagnostics, tests). */
export function usageSnapshotCacheStats(): { entries: number; records: number; bufferBytes: number } {
  let records = 0
  const blocks = new Set<ArrayBufferLike>()
  for (const entry of cache.values()) {
    records += entry.records.length
    for (const b of [entry.head, entry.tail, entry.pending]) if (b.length > 0) blocks.add(b.buffer)
  }
  let bufferBytes = 0
  for (const block of blocks) bufferBytes += block.byteLength
  return { entries: cache.size, records, bufferBytes }
}

/** Resolve `baseDir` once so cache keys and file lookup use one spelling. */
function resolvedBaseDir(baseDir?: string): string {
  return resolve(baseDir ?? defaultTranscriptBaseDir())
}

/** Persisted cache path under the daemon's data directory. */
export function usageSnapshotCachePath(baseDir?: string): string {
  return join(resolvedBaseDir(baseDir), USAGE_SNAPSHOT_CACHE_FILE)
}

/** Read back every `usage_snapshot` line from one session's events.jsonl, in
 *  on-disk order. Returns `[]` when the file is missing/unreadable or has no
 *  such lines; skips any malformed or non-`usage_snapshot` line. Never throws.
 *  Only bytes appended since the previous read are re-read. */
export async function readUsageSnapshots(
  sessionId: string,
  baseDir?: string,
): Promise<UsageSnapshotRecord[]> {
  const base = resolvedBaseDir(baseDir)
  const path = sessionEventsPath(sessionId, base)
  return withPathLock(path, async () => {
    await ensurePersistedCacheLoaded(base)
    return readIncremental(path, base)
  })
}

/** Flush any pending persisted cache writes now (best-effort, never throws).
 *  `collectSessionSnapshots` awaits this at the end of a rollup so a
 *  short-lived process still leaves the warm cache behind for the next one. */
export async function flushUsageSnapshotCache(): Promise<void> {
  const dirs = [...dirtyBaseDirs]
  for (const dir of dirs) {
    const timer = persistTimers.get(dir)
    if (timer) clearTimeout(timer)
    persistTimers.delete(dir)
  }
  await Promise.all(dirs.map(dir => persistCache(dir)))
}

/** Serialize reads of the same transcript so two concurrent rollups cannot both
 *  consume (and record) the same appended tail. Files stay concurrent with each
 *  other. */
async function withPathLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const previous = pathLocks.get(path) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  pathLocks.set(path, settled)
  try {
    return await run
  } finally {
    if (pathLocks.get(path) === settled) pathLocks.delete(path)
  }
}

async function readIncremental(path: string, base: string): Promise<UsageSnapshotRecord[]> {
  let handle: FileHandle
  try {
    handle = await open(path, "r")
  } catch {
    if (cache.delete(path)) markCacheDirty(base)
    return []
  }
  try {
    const stat = await handle.stat()
    let entry = cache.get(path)
    if (entry && !isReusable(entry, stat)) {
      cache.delete(path)
      markCacheDirty(base)
      entry = undefined
    }
    if (entry?.fromDisk) {
      // Same identity + size was enough for a persisted entry; an appended
      // tail must also match the sampled prefix, since a replaced file could
      // reuse the inode while being larger than the cached offset.
      const prefixOk =
        stat.size === entry.readSize ? true : await prefixMatches(handle, entry)
      if (prefixOk) {
        entry.fromDisk = false
      } else {
        cache.delete(path)
        markCacheDirty(base)
        entry = undefined
      }
    }
    if (!entry) {
      entry = {
        dev: stat.dev,
        ino: stat.ino,
        readSize: 0,
        pending: EMPTY,
        records: [],
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        head: EMPTY,
        tail: EMPTY,
      }
      cache.set(path, entry)
      markCacheDirty(base)
    }
    if (stat.size > entry.readSize) {
      await consumeTail(handle, entry, stat.size, stat.mtimeMs, stat.ctimeMs)
      markCacheDirty(base)
    } else if (stat.size === entry.readSize) {
      entry.mtimeMs = stat.mtimeMs
      entry.ctimeMs = stat.ctimeMs
    }
    touchEntry(path, entry, base)
    return snapshotResult(entry)
  } catch {
    // A failure opening/stat-ing/reading must not sink the rollup: return what
    // the cache already holds (empty on a first read), same as the old reader's
    // "records parsed so far".
    const entry = cache.get(path)
    return entry ? snapshotResult(entry) : []
  } finally {
    await handle.close().catch(() => {})
  }
}

/** An append-only transcript stays valid as long as it is the same file and
 *  has not shrunk; a same-size mtime/ctime change can only be an in-place
 *  rewrite, so re-read that from zero rather than trust the projection. */
function isReusable(
  entry: SnapshotFileCache,
  stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
): boolean {
  if (entry.dev !== stat.dev || entry.ino !== stat.ino) return false
  if (stat.size < entry.readSize) return false
  if (stat.size === entry.readSize && (stat.mtimeMs !== entry.mtimeMs || stat.ctimeMs !== entry.ctimeMs)) {
    return false
  }
  return true
}

/** Verify that a persisted entry's consumed prefix still matches the file on
 *  disk before appending to it (guards against an inode-reusing replacement
 *  that is larger than the cached offset). A read error is "no match" so the
 *  caller falls back to a full read. */
async function prefixMatches(handle: FileHandle, entry: SnapshotFileCache): Promise<boolean> {
  try {
    const len = Math.min(FINGERPRINT_BYTES, entry.readSize)
    if (len === 0) return true
    const head = Buffer.alloc(len)
    const { bytesRead: headRead } = await handle.read(head, 0, len, 0)
    if (headRead !== len || !head.equals(entry.head)) return false
    if (entry.readSize <= FINGERPRINT_BYTES) return true
    const tail = Buffer.alloc(len)
    const { bytesRead: tailRead } = await handle.read(tail, 0, len, entry.readSize - len)
    return tailRead === len && tail.equals(entry.tail)
  } catch {
    return false
  }
}

/** Read `[entry.readSize, targetSize)` in chunks, split complete lines out of
 *  the carry, and advance the cache after each chunk (so a mid-stream error
 *  keeps every complete line already parsed and never double-counts on retry). */
async function consumeTail(
  handle: FileHandle,
  entry: SnapshotFileCache,
  targetSize: number,
  mtimeMs: number,
  ctimeMs: number,
): Promise<void> {
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES)
  let carry = entry.pending
  let position = entry.readSize
  while (position < targetSize) {
    const want = Math.min(READ_CHUNK_BYTES, targetSize - position)
    const { bytesRead } = await handle.read(chunk, 0, want, position)
    if (bytesRead <= 0) break
    position += bytesRead
    const fresh = chunk.subarray(0, bytesRead)
    // Update identity samples over the bytes actually consumed.
    if (entry.head.length < FINGERPRINT_BYTES) {
      const need = FINGERPRINT_BYTES - entry.head.length
      const slice = fresh.subarray(0, Math.min(need, fresh.length))
      entry.head = ownedBytes(Buffer.concat([entry.head, slice]))
    }
    const tailJoined = entry.tail.length > 0 ? Buffer.concat([entry.tail, fresh]) : fresh
    entry.tail = ownedBytes(
      tailJoined.length > FINGERPRINT_BYTES
        ? tailJoined.subarray(tailJoined.length - FINGERPRINT_BYTES)
        : tailJoined,
    )
    const data = carry.length > 0 ? Buffer.concat([carry, fresh]) : fresh
    let start = 0
    let newline = data.indexOf(0x0a, start)
    while (newline !== -1) {
      const line = data.subarray(start, newline)
      if (line.indexOf(USAGE_SNAPSHOT_BYTES) !== -1) {
        const record = parseUsageSnapshotLine(line.toString("utf8"))
        if (record) entry.records.push(record)
      }
      start = newline + 1
      newline = data.indexOf(0x0a, start)
    }
    carry = start < data.length ? ownedBytes(data.subarray(start)) : EMPTY
    entry.pending = carry
    entry.readSize = position
  }
  entry.mtimeMs = mtimeMs
  entry.ctimeMs = ctimeMs
}

/** Complete-line records plus (without committing) a trailing line that lacks a
 *  newline — matches the old reader, which also parsed a final unterminated
 *  line, while leaving the bytes pending so a later append completes it once. */
function snapshotResult(entry: SnapshotFileCache): UsageSnapshotRecord[] {
  if (entry.pending.length === 0) return entry.records.slice()
  const out = entry.records.slice()
  if (entry.pending.indexOf(USAGE_SNAPSHOT_BYTES) !== -1) {
    const record = parseUsageSnapshotLine(entry.pending.toString("utf8"))
    if (record) out.push(record)
  }
  return out
}

function parseUsageSnapshotLine(line: string): UsageSnapshotRecord | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  let rec: Record<string, unknown>
  try {
    rec = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (rec.kind !== "usage_snapshot") return undefined
  return projectUsageSnapshotRecord(rec)
}

/** Validate + project one parsed record (transcript line or persisted entry)
 *  down to the reducer's input shape. Shared so a persisted record is held to
 *  exactly the same schema as a freshly read one. */
function projectUsageSnapshotRecord(rec: Record<string, unknown>): UsageSnapshotRecord | undefined {
  if (rec === null || typeof rec !== "object") return undefined
  // `ts` is stamped by writeRecord; a snapshot missing it can't be windowed,
  // so skip it rather than emit an un-orderable record.
  if (typeof rec.ts !== "string") return undefined
  const source = rec.source
  if (
    source !== "adapter" &&
    source !== "computed" &&
    source !== "no-pricing" &&
    source !== "none"
  ) {
    return undefined
  }
  const record: UsageSnapshotRecord = { ts: rec.ts, source }
  if (typeof rec.costUsd === "number") record.costUsd = rec.costUsd
  if (typeof rec.tokensIn === "number") record.tokensIn = rec.tokensIn
  if (typeof rec.tokensOut === "number") record.tokensOut = rec.tokensOut
  // Cache split: the writer records it on every snapshot that carries it
  // (claude-code's transcript reader, hermes state.db, opencode.db). A
  // snapshot without it keeps the field ABSENT, never a 0.
  if (typeof rec.cacheReadTokens === "number") record.cacheReadTokens = rec.cacheReadTokens
  if (typeof rec.cacheWriteTokens === "number") record.cacheWriteTokens = rec.cacheWriteTokens
  if (typeof rec.outputIncludesReasoning === "boolean") record.outputIncludesReasoning = rec.outputIncludesReasoning
  if (typeof rec.textTokens === "number") record.textTokens = rec.textTokens
  if (typeof rec.reasoningTokens === "number") record.reasoningTokens = rec.reasoningTokens
  if (typeof rec.genWallTokens === "number") record.genWallTokens = rec.genWallTokens
  if (typeof rec.genWallMs === "number") record.genWallMs = rec.genWallMs
  if (typeof rec.textWallTokens === "number") record.textWallTokens = rec.textWallTokens
  if (typeof rec.textWallMs === "number") record.textWallMs = rec.textWallMs
  if (typeof rec.reasoningWallTokens === "number") record.reasoningWallTokens = rec.reasoningWallTokens
  if (typeof rec.reasoningWallMs === "number") record.reasoningWallMs = rec.reasoningWallMs
  // Activity and context counters (cumulative, omitted when unreported).
  if (typeof rec.turns === "number") record.turns = rec.turns
  if (typeof rec.toolCalls === "number") record.toolCalls = rec.toolCalls
  if (typeof rec.durationMs === "number") record.durationMs = rec.durationMs
  if (typeof rec.contextSize === "number") record.contextSize = rec.contextSize
  if (typeof rec.contextUsed === "number") record.contextUsed = rec.contextUsed
  if (typeof rec.model === "string") record.model = rec.model
  if (
    rec.billing === "subscription" ||
    rec.billing === "api-key" ||
    rec.billing === "free" ||
    rec.billing === "unknown"
  ) {
    record.billing = rec.billing
  }
  if (typeof rec.paidCostUsd === "number") record.paidCostUsd = rec.paidCostUsd
  return record
}

// ---------------------------------------------------------------------------
// Persisted incremental cache
// ---------------------------------------------------------------------------

/** Load the persisted entries for `baseDir` once per process (or once after a
 *  reset). Unreadable, oversized, corrupt or wrong-version files are ignored:
 *  the caller then falls back to a full read, never to a wrong projection. */
async function ensurePersistedCacheLoaded(baseDir: string): Promise<void> {
  if (loadedBaseDirs.has(baseDir)) return
  const inFlight = loadPromises.get(baseDir)
  if (inFlight) {
    await inFlight
    return
  }
  const load = loadPersistedCache(baseDir).finally(() => {
    loadPromises.delete(baseDir)
  })
  loadPromises.set(baseDir, load)
  await load
}

async function loadPersistedCache(baseDir: string): Promise<void> {
  try {
    const path = usageSnapshotCachePath(baseDir)
    // Size-check before reading so a corrupt/huge file cannot sink the daemon.
    if ((await stat(path)).size > MAX_PERSISTED_CACHE_BYTES) return
    const raw = await readFile(path, "utf8")
    if (Buffer.byteLength(raw) > MAX_PERSISTED_CACHE_BYTES) return
    const parsed = JSON.parse(raw) as Partial<PersistedCacheFile> | null
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      parsed.version !== CACHE_VERSION ||
      parsed.entries === null ||
      typeof parsed.entries !== "object" ||
      Array.isArray(parsed.entries)
    ) {
      return
    }
    const prefix = baseDir.endsWith(sep) ? baseDir : baseDir + sep
    const decoded: Array<[string, SnapshotFileCache]> = []
    for (const [path, rawEntry] of Object.entries(parsed.entries)) {
      // Any malformed entry condemns the file: a corrupt cache must never be
      // partially trusted, and one clean full read rebuilds it.
      if (!path.startsWith(prefix)) return
      const entry = decodePersistedEntry(rawEntry)
      if (!entry) return
      decoded.push([path, entry])
    }
    // Most recently modified first, up to the cap, inserted oldest first so
    // the LRU order starts as modification order.
    const kept = decoded
      .filter(([path]) => !cache.has(path))
      .sort((a, b) => b[1].mtimeMs - a[1].mtimeMs)
      .slice(0, Math.max(0, maxEntries - cache.size))
      .reverse()
    for (const [path, entry] of kept) cache.set(path, entry)
    if (kept.length < decoded.length) markCacheDirty(baseDir)
  } catch {
    // Absent/corrupt cache → cold read. Never throws.
  } finally {
    loadedBaseDirs.add(baseDir)
  }
}

function decodePersistedEntry(raw: unknown): SnapshotFileCache | undefined {
  if (raw === null || typeof raw !== "object") return undefined
  const e = raw as Record<string, unknown>
  const dev = e.dev
  const ino = e.ino
  const readSize = e.readSize
  const mtimeMs = e.mtimeMs
  const ctimeMs = e.ctimeMs
  if (
    typeof dev !== "number" || !Number.isFinite(dev) ||
    typeof ino !== "number" || !Number.isFinite(ino) ||
    typeof readSize !== "number" || !Number.isFinite(readSize) || readSize < 0 ||
    typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs) ||
    typeof ctimeMs !== "number" || !Number.isFinite(ctimeMs) ||
    typeof e.pending !== "string" ||
    typeof e.head !== "string" ||
    typeof e.tail !== "string" ||
    !Array.isArray(e.records)
  ) {
    return undefined
  }
  let pending: Buffer
  try {
    pending = ownedBytes(Buffer.from(e.pending, "base64"))
  } catch {
    return undefined
  }
  // Trailing carry is, by construction, newline-free and within the consumed
  // prefix; anything else is a corrupt entry.
  if (pending.length > readSize || pending.indexOf(0x0a) !== -1) return undefined
  const sampleLen = Math.min(FINGERPRINT_BYTES, readSize)
  let head: Buffer
  let tail: Buffer
  try {
    head = ownedBytes(Buffer.from(e.head, "base64"))
    tail = ownedBytes(Buffer.from(e.tail, "base64"))
  } catch {
    return undefined
  }
  if (head.length !== sampleLen || tail.length !== sampleLen) return undefined
  const records: UsageSnapshotRecord[] = []
  for (const rawRecord of e.records) {
    if (rawRecord === null || typeof rawRecord !== "object" || Array.isArray(rawRecord)) {
      return undefined
    }
    const record = projectUsageSnapshotRecord(rawRecord as Record<string, unknown>)
    if (!record) return undefined
    records.push(record)
  }
  return { dev, ino, readSize, pending, records, mtimeMs, ctimeMs, head, tail, fromDisk: true }
}

function markCacheDirty(baseDir: string): void {
  dirtyBaseDirs.add(baseDir)
  const existing = persistTimers.get(baseDir)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    persistTimers.delete(baseDir)
    void persistCache(baseDir)
  }, PERSIST_DEBOUNCE_MS)
  // Never keep a short-lived CLI process alive just to flush the cache.
  timer.unref?.()
  persistTimers.set(baseDir, timer)
}

function persistCache(baseDir: string): Promise<void> {
  const previous = persistChains.get(baseDir) ?? Promise.resolve()
  const run = previous.then(
    () => writePersistedCache(baseDir),
    () => writePersistedCache(baseDir),
  )
  const settled = run
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (persistChains.get(baseDir) === settled) persistChains.delete(baseDir)
    })
  persistChains.set(baseDir, settled)
  return settled
}

async function writePersistedCache(baseDir: string): Promise<void> {
  dirtyBaseDirs.delete(baseDir)
  const prefix = baseDir.endsWith(sep) ? baseDir : baseDir + sep
  const entries: Record<string, PersistedSnapshotEntry> = {}
  for (const [path, entry] of cache) {
    if (!path.startsWith(prefix)) continue
    entries[path] = {
      dev: entry.dev,
      ino: entry.ino,
      readSize: entry.readSize,
      mtimeMs: entry.mtimeMs,
      ctimeMs: entry.ctimeMs,
      pending: entry.pending.toString("base64"),
      head: entry.head.toString("base64"),
      tail: entry.tail.toString("base64"),
      records: entry.records,
    }
  }
  const payload = JSON.stringify({ version: CACHE_VERSION, entries } satisfies PersistedCacheFile)
  if (Buffer.byteLength(payload) > MAX_PERSISTED_CACHE_BYTES) return
  const target = usageSnapshotCachePath(baseDir)
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    await mkdir(baseDir, { recursive: true })
    await writeFile(tmp, payload, "utf8")
    await rename(tmp, target)
  } catch {
    await unlink(tmp).catch(() => {})
    // Best-effort cache: a read-only/unwritable base dir must not fail a rollup.
  }
}
