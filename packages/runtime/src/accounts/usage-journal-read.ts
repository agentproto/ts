/**
 * Reader for the local usage journal (see `usage-journal.ts`).
 *
 * Reads the append-only `records-<YYYY-MM-DD>.jsonl` day files under the
 * agentproto home, validates each line, deduplicates by `eventId` (a
 * re-read or an imported replay never counts twice) and groups the records
 * into per-session snapshot lists shaped like the transcript reader's
 * `UsageSnapshotRecord` output, so the pure rollup reducer consumes either
 * source unchanged.
 *
 * A parsed day file is cached by its live stat identity: an unchanged file is
 * not re-read. Growth on the same inode can resume after the cached prefix
 * when its boundaries still match. A missing or unreadable journal simply
 * yields no sessions, which lets the collector
 * fall back to the transcripts.
 *
 * Two record versions are read: the current one (`USAGE_JOURNAL_SCHEMA`), whose
 * money is the exact double re-encoded (see `decimalString`), and the first one
 * (`USAGE_JOURNAL_SCHEMA_V1`), whose twelve-decimal money cannot reproduce the
 * transcript's last digits. A session holding any v1 record is reported
 * `exact: false`, and the collector keeps its transcript: serving it would move
 * the totals.
 *
 * The reader deliberately does NOT map `account` to `profileRef`: a journal
 * record's `account` is the descriptor's `accessProfile.profileRef` OR its
 * `accessSlot` name, and the two are not interchangeable. Attribution comes
 * from the descriptor/index sidecar; a session with neither keeps no
 * `profileRef`, matching the transcript path.
 */

import { open, readdir, type FileHandle } from "node:fs/promises"
import { join } from "node:path"

import { usageJournalDir, USAGE_JOURNAL_SCHEMA, USAGE_JOURNAL_SCHEMA_V1 } from "./usage-journal.js"
import type { UsageSnapshotRecord } from "./usage-rollup.js"

const JOURNAL_FILE_RE = /^records-\d{4}-\d{2}-\d{2}\.jsonl$/

interface ParsedJournalRecord {
  eventId: string
  sessionId: string
  ts: string
  tsMs: number
  harness?: string
  /** `false` for a v1 record: money was written at twelve decimals, so its
   *  amounts are not the exact doubles the transcript holds. */
  exact: boolean
  snapshot: UsageSnapshotRecord
}

interface CachedJournalFile {
  key: string
  identity: string
  size: number
  terminated: boolean
  prefixStart: Buffer
  prefixEnd: Buffer
  records: ParsedJournalRecord[]
  /** Non-empty lines that did not parse into a record. */
  skipped: number
}

/** What one day file yielded: its records, and whether it could be trusted. */
interface DayFileRead {
  records: ParsedJournalRecord[]
  /** Non-empty lines that did not parse — a torn line from a killed write. */
  skipped: number
  /** The file exists but could not be read (EACCES, EIO). */
  unreadable: boolean
}

const fileCache = new Map<string, CachedJournalFile>()
/** The newest read of each day file still running, so the next one waits for it. */
const fileReads = new Map<string, Promise<DayFileRead>>()
const CACHE_IDLE_MS = 60_000
let idleTimer: ReturnType<typeof setTimeout> | undefined
let activeReads = 0
let cacheGeneration = 0

/** Drop the parsed-file cache. Tests, and a caller that just rewrote the store. */
export function resetUsageJournalReadCache(): void {
  clearTimeout(idleTimer)
  idleTimer = undefined
  cacheGeneration++
  fileCache.clear()
}

/** One session as the journal knows it, before descriptor attribution is
 *  joined for the session-type dimension. */
export interface UsageJournalSession {
  sessionId: string
  harness?: string
  /** All valid records for the session in journal order. */
  snapshots: UsageSnapshotRecord[]
  /** Timestamp of the newest snapshot, or 0 when there is none. */
  latestTsMs: number
  /** Timestamp of the OLDEST snapshot, or 0 when there is none. A rollup window
   *  that starts strictly after it has the session's pre-window baseline here,
   *  so its transcript does not have to be read. */
  firstTsMs: number
  /** Every record of this session was written by the CURRENT schema version, so
   *  its amounts are the exact doubles the transcript holds and every counter
   *  the writer mirrors is projected. A session holding one v1 record is not
   *  exact: reading it would move the totals, so its transcript stays the
   *  source. */
  exact: boolean
}

/** The journal as a whole: its sessions, and how far back it provably reaches. */
export interface UsageJournalRead {
  sessions: Map<string, UsageJournalSession>
  /** Timestamp of the OLDEST record in the whole journal, or 0 when it holds
   *  none. A session that STARTED at or after this instant began while the
   *  journal was already recording, so the journal saw its first snapshot. */
  startMs: number
  /** Non-empty lines that did not parse: a write the process never finished. */
  skipped: number
  /** Day files that exist but could not be read. */
  unreadable: number
}

export function usageJournalReadCacheStats(): { entries: number; records: number } {
  let records = 0
  for (const entry of fileCache.values()) records += entry.records.length
  return { entries: fileCache.size, records }
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function decimalNumber(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined
  if (typeof value === "string" && value.trim() === "") return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function isBilling(value: unknown): value is "subscription" | "api-key" | "free" | "unknown" | "batch" {
  return (
    value === "subscription" ||
    value === "api-key" ||
    value === "free" ||
    value === "unknown" ||
    // A batch job's own usage line (`appendBatchUsageJournal`): there is no
    // session and no subscription behind it, only the provider's batch charge.
    value === "batch"
  )
}

function isSource(value: unknown): value is UsageSnapshotRecord["source"] {
  return (
    value === "adapter" ||
    value === "computed" ||
    value === "no-pricing" ||
    value === "none" ||
    // Same line, carrying an authoritative `costUsd`: a record this reader
    // rejects is a spend no rollup can see, and it also counts as a torn write.
    value === "batch"
  )
}

function parseJournalLine(line: string): ParsedJournalRecord | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!isRecord(raw)) return undefined
  if (raw.schema !== USAGE_JOURNAL_SCHEMA && raw.schema !== USAGE_JOURNAL_SCHEMA_V1) return undefined
  if (typeof raw.eventId !== "string" || raw.eventId === "") return undefined
  if (typeof raw.sessionId !== "string" || raw.sessionId === "") return undefined
  if (typeof raw.ts !== "string") return undefined
  const tsMs = Date.parse(raw.ts)
  if (Number.isNaN(tsMs)) return undefined
  if (!isSource(raw.source) || !isRecord(raw.usage)) return undefined

  const usage = raw.usage
  const snapshot: UsageSnapshotRecord = { ts: raw.ts, source: raw.source }
  const costUsd = decimalNumber(usage.costUsd)
  if (costUsd !== undefined) snapshot.costUsd = costUsd
  const paidCostUsd = decimalNumber(usage.paidCostUsd)
  if (paidCostUsd !== undefined) snapshot.paidCostUsd = paidCostUsd
  // Every cumulative counter `usage-journal.ts` writes, so a journal record
  // projects to the same shape a transcript line does. A field the writer did
  // not store stays ABSENT here, exactly as it reads in the transcript.
  const numericFields = [
    "tokensIn",
    "tokensOut",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
    "textTokens",
    "genWallTokens",
    "genWallMs",
    "textWallTokens",
    "textWallMs",
    "reasoningWallTokens",
    "reasoningWallMs",
    "turns",
    "toolCalls",
    "durationMs",
    "contextSize",
    "contextUsed",
  ] as const satisfies readonly (keyof UsageSnapshotRecord)[]
  for (const key of numericFields) {
    const value = finiteNumber(usage[key])
    if (value !== undefined) snapshot[key] = value
  }
  if (typeof usage.outputIncludesReasoning === "boolean") {
    snapshot.outputIncludesReasoning = usage.outputIncludesReasoning
  }
  if (typeof raw.model === "string") snapshot.model = raw.model
  if (isBilling(raw.billing)) snapshot.billing = raw.billing

  return {
    eventId: raw.eventId,
    sessionId: raw.sessionId,
    ts: raw.ts,
    tsMs,
    exact: raw.schema === USAGE_JOURNAL_SCHEMA,
    ...(typeof raw.harness === "string" ? { harness: raw.harness } : {}),
    snapshot,
  }
}

const PREFIX_SAMPLE_BYTES = 256

async function readPrefixSample(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const sample = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await file.read(sample, offset, length - offset, position + offset)
    if (bytesRead === 0) throw new Error("Journal changed while sampling its prefix")
    offset += bytesRead
  }
  return sample
}

async function canResume(file: FileHandle, cached: CachedJournalFile): Promise<boolean> {
  const start = await readPrefixSample(file, 0, cached.prefixStart.length)
  if (!start.equals(cached.prefixStart)) return false
  if (cached.prefixEnd.length === 0) return true
  const end = await readPrefixSample(file, cached.size - cached.prefixEnd.length, cached.prefixEnd.length)
  return end.equals(cached.prefixEnd)
}

/**
 * One read of a day file at a time. Readers that arrive together on a cold cache
 * would each parse, and hold, their own copy of the whole file: hundreds of MB
 * apiece on a journal of a million records. Taking turns, the first one fills the
 * cache and the others get its records, plus whatever was appended meanwhile.
 */
function readDayFile(path: string, generation: number): Promise<DayFileRead> {
  const running = fileReads.get(path)
  // `loadDayFile` never rejects, so neither does the chain.
  const read = running
    ? running.then(() => loadDayFile(path, generation))
    : loadDayFile(path, generation)
  fileReads.set(path, read)
  return read.finally(() => {
    if (fileReads.get(path) === read) fileReads.delete(path)
  })
}

async function loadDayFile(path: string, generation: number): Promise<DayFileRead> {
  const cached = fileCache.get(path)
  try {
    await using file = await open(path, "r")
    const info = await file.stat()
    const identity = `${info.dev}:${info.ino}`
    const key = `${identity}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
    if (cached?.key === key) return { records: cached.records, skipped: cached.skipped, unreadable: false }

    // The writer uses O_APPEND. Check both ends of the cached prefix for
    // in-place rewrites before reusing it. Bounded samples cannot distinguish
    // edits entirely between those samples from an ordinary append.
    const previous = cached?.identity === identity && cached.terminated && info.size > cached.size
      && await canResume(file, cached)
      ? cached
      : undefined
    const start = previous?.size ?? 0
    const appended: ParsedJournalRecord[] = []
    let skipped = previous?.skipped ?? 0
    const parse = (line: string): void => {
      if (line.trim() === "") return
      const record = parseJournalLine(line)
      if (record) appended.push(record)
      else skipped++
    }

    let pending = ""
    if (info.size > start) {
      const stream = file.createReadStream({ start, end: info.size - 1, encoding: "utf8", autoClose: false })
      for await (const chunk of stream) {
        const lines = (pending + chunk).split("\n")
        pending = lines.pop()!
        for (const line of lines) parse(line)
      }
      if (stream.bytesRead !== info.size - start) throw new Error("Journal changed during read")
    }
    // Preserve the interpretation of a final line without a newline. Re-read
    // it from zero on growth because the next append may complete that line.
    parse(pending)
    const records = previous ? previous.records.concat(appended) : appended
    if (generation === cacheGeneration && fileCache.get(path) === cached) {
      const sampleSize = Math.min(info.size, PREFIX_SAMPLE_BYTES)
      const prefixStart = previous?.prefixStart.length === sampleSize
        ? previous.prefixStart
        : await readPrefixSample(file, 0, sampleSize)
      const endSize = Math.min(info.size - sampleSize, PREFIX_SAMPLE_BYTES)
      const prefixEnd = await readPrefixSample(file, info.size - endSize, endSize)
      // Reading the samples yields to other readers and cache resets.
      if (generation === cacheGeneration && fileCache.get(path) === cached) {
        fileCache.set(path, { key, identity, size: info.size, terminated: pending === "", records, skipped, prefixStart, prefixEnd })
      }
    }
    return { records, skipped, unreadable: false }
  } catch (error) {
    if (generation === cacheGeneration && fileCache.get(path) === cached) fileCache.delete(path)
    return { records: [], skipped: 0, unreadable: (error as NodeJS.ErrnoException).code !== "ENOENT" }
  }
}

function isJournalFile(name: string): boolean {
  return JOURNAL_FILE_RE.test(name)
}

/** Read and group every valid journal record by session. Never throws: a
 *  missing directory is an empty journal, a malformed line is skipped. */
export async function readUsageJournalSessions(
  dir: string = usageJournalDir(),
): Promise<UsageJournalRead> {
  clearTimeout(idleTimer)
  activeReads++
  try {
    return await collectJournalSessions(dir, cacheGeneration)
  } finally {
    if (--activeReads === 0 && fileCache.size > 0) {
      idleTimer = setTimeout(resetUsageJournalReadCache, CACHE_IDLE_MS)
      idleTimer.unref()
    }
  }
}

async function collectJournalSessions(dir: string, generation: number): Promise<UsageJournalRead> {
  let names: string[]
  try {
    names = (await readdir(dir)).filter(isJournalFile).sort()
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT"
    return { sessions: new Map(), startMs: 0, skipped: 0, unreadable: missing ? 0 : 1 }
  }
  // One record per `eventId`, and the LAST write wins. A journal-ahead record
  // (the process died between the append and the transcript line) and the
  // transcript's next snapshot can share an `eventId`, because a restart
  // re-derives the next sequence number from the file and reuses it. Both are
  // real writes; the later one is the cumulative reading the transcript
  // actually holds and it already contains the earlier spend, so keeping it —
  // rather than the orphan — is what keeps a journal-served total equal to the
  // transcript's instead of below it. Records stay in write order: the survivor
  // sits where its last write happened.
  const byEventId = new Map<string, ParsedJournalRecord>()
  let skipped = 0
  let unreadable = 0
  for (const name of names) {
    const read = await readDayFile(join(dir, name), generation)
    skipped += read.skipped
    if (read.unreadable) unreadable += 1
    for (const record of read.records) {
      byEventId.delete(record.eventId)
      byEventId.set(record.eventId, record)
    }
  }
  const sessions = new Map<string, UsageJournalSession>()
  let startMs = 0
  for (const record of byEventId.values()) {
    if (startMs === 0 || record.tsMs < startMs) startMs = record.tsMs
    let session = sessions.get(record.sessionId)
    if (!session) {
      session = { sessionId: record.sessionId, snapshots: [], latestTsMs: 0, firstTsMs: 0, exact: true }
      sessions.set(record.sessionId, session)
    }
    session.snapshots.push(record.snapshot)
    if (record.tsMs > session.latestTsMs) session.latestTsMs = record.tsMs
    if (session.firstTsMs === 0 || record.tsMs < session.firstTsMs) session.firstTsMs = record.tsMs
    if (!record.exact) session.exact = false
    if (record.harness !== undefined) session.harness = record.harness
  }
  return { sessions, startMs, skipped, unreadable }
}
