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
 * Incremental per session: the parsed projection is cached in memory keyed by
 * the transcript path, together with the byte offset already consumed and any
 * trailing newline-less fragment. A later rollup stats each file and reads
 * ONLY the appended tail — a session whose transcript has not grown costs one
 * `stat` and no disk read at all (the rollup used to re-stream every transcript
 * in the window on every call, 50 s on 24 h). The cache is invalidated when the
 * file is replaced (dev/ino), shrunk/truncated, or rewritten in place at the
 * same size (mtime change); a freshly appended snapshot is therefore visible
 * to the very next rollup. A per-path lock keeps concurrent rollups from
 * reading the same tail twice.
 *
 * "Absence is not an error", same convention as `readCommandLogEntry` /
 * `readToolCallRecords`: a missing/unreadable file returns `[]`, a read that
 * fails mid-stream returns the records parsed so far, and a single malformed
 * line is skipped rather than aborting the read.
 */

import { open, type FileHandle } from "node:fs/promises"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import type { UsageSnapshotRecord } from "./usage-rollup.js"

/** Bytes per read when consuming a new tail. */
const READ_CHUNK_BYTES = 1024 * 1024
/** ASCII needle present on every `usage_snapshot` line. */
const USAGE_SNAPSHOT_BYTES = Buffer.from("usage_snapshot")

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
}

const cache = new Map<string, SnapshotFileCache>()
const pathLocks = new Map<string, Promise<void>>()

/** Drop the process-local incremental cache. Tests, and a caller that just
 *  rewrote or deleted the store. */
export function resetUsageSnapshotCache(): void {
  cache.clear()
}

/** Read back every `usage_snapshot` line from one session's events.jsonl, in
 *  on-disk order. Returns `[]` when the file is missing/unreadable or has no
 *  such lines; skips any malformed or non-`usage_snapshot` line. Never throws.
 *  Only bytes appended since the previous read are re-read. */
export async function readUsageSnapshots(
  sessionId: string,
  baseDir?: string,
): Promise<UsageSnapshotRecord[]> {
  const path = sessionEventsPath(sessionId, baseDir)
  return withPathLock(path, () => readIncremental(path))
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

async function readIncremental(path: string): Promise<UsageSnapshotRecord[]> {
  let handle: FileHandle
  try {
    handle = await open(path, "r")
  } catch {
    cache.delete(path)
    return []
  }
  try {
    const stat = await handle.stat()
    let entry = cache.get(path)
    if (entry && !isReusable(entry, stat)) {
      cache.delete(path)
      entry = undefined
    }
    if (!entry) {
      entry = {
        dev: stat.dev,
        ino: stat.ino,
        readSize: 0,
        pending: Buffer.alloc(0),
        records: [],
        mtimeMs: stat.mtimeMs,
      }
      cache.set(path, entry)
    }
    if (stat.size > entry.readSize) {
      await consumeTail(handle, entry, stat.size, stat.mtimeMs)
    } else if (stat.size === entry.readSize) {
      entry.mtimeMs = stat.mtimeMs
    }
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
 *  has not shrunk; a same-size mtime change can only be an in-place rewrite,
 *  so re-read that from zero rather than trust the projection. */
function isReusable(
  entry: SnapshotFileCache,
  stat: { dev: number; ino: number; size: number; mtimeMs: number },
): boolean {
  if (entry.dev !== stat.dev || entry.ino !== stat.ino) return false
  if (stat.size < entry.readSize) return false
  if (stat.size === entry.readSize && stat.mtimeMs !== entry.mtimeMs) return false
  return true
}

/** Read `[entry.readSize, targetSize)` in chunks, split complete lines out of
 *  the carry, and advance the cache after each chunk (so a mid-stream error
 *  keeps every complete line already parsed and never double-counts on retry). */
async function consumeTail(
  handle: FileHandle,
  entry: SnapshotFileCache,
  targetSize: number,
  mtimeMs: number,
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
    carry = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0)
    entry.pending = carry
    entry.readSize = position
  }
  entry.mtimeMs = mtimeMs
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
  if (typeof rec.reasoningTokens === "number") record.reasoningTokens = rec.reasoningTokens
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
