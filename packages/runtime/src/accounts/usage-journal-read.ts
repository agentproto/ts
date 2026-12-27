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
 * not re-read, a replaced or rewritten file is re-parsed from zero. A missing
 * or unreadable journal simply yields no sessions, which lets the collector
 * fall back to the transcripts.
 *
 * The reader deliberately does NOT map `account` to `profileRef`: a journal
 * record's `account` is the descriptor's `accessProfile.profileRef` OR its
 * `accessSlot` name, and the two are not interchangeable. Attribution comes
 * from the descriptor/index sidecar; a session with neither keeps no
 * `profileRef`, matching the transcript path.
 */

import { readFile, readdir, stat } from "node:fs/promises"
import { join } from "node:path"

import { usageJournalDir, USAGE_JOURNAL_SCHEMA } from "./usage-journal.js"
import type { UsageSnapshotRecord } from "./usage-rollup.js"

const JOURNAL_FILE_RE = /^records-\d{4}-\d{2}-\d{2}\.jsonl$/

interface ParsedJournalRecord {
  eventId: string
  sessionId: string
  ts: string
  tsMs: number
  harness?: string
  snapshot: UsageSnapshotRecord
}

interface CachedJournalFile {
  key: string
  records: ParsedJournalRecord[]
}

const fileCache = new Map<string, CachedJournalFile>()

/** Drop the parsed-file cache. Tests, and a caller that just rewrote the store. */
export function resetUsageJournalReadCache(): void {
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

function isBilling(value: unknown): value is "subscription" | "api-key" | "free" | "unknown" {
  return value === "subscription" || value === "api-key" || value === "free" || value === "unknown"
}

function isSource(value: unknown): value is UsageSnapshotRecord["source"] {
  return value === "adapter" || value === "computed" || value === "no-pricing" || value === "none"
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
  if (raw.schema !== USAGE_JOURNAL_SCHEMA) return undefined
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
    ...(typeof raw.harness === "string" ? { harness: raw.harness } : {}),
    snapshot,
  }
}

async function readDayFile(path: string): Promise<ParsedJournalRecord[]> {
  let info
  try {
    info = await stat(path)
  } catch {
    fileCache.delete(path)
    return []
  }
  const key = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
  const cached = fileCache.get(path)
  if (cached?.key === key) return cached.records
  try {
    const raw = await readFile(path, "utf8")
    const records: ParsedJournalRecord[] = []
    for (const line of raw.split("\n")) {
      const parsed = parseJournalLine(line)
      if (parsed) records.push(parsed)
    }
    fileCache.set(path, { key, records })
    return records
  } catch {
    fileCache.delete(path)
    return []
  }
}

function isJournalFile(name: string): boolean {
  return JOURNAL_FILE_RE.test(name)
}

/** Read and group every valid journal record by session. Never throws: a
 *  missing directory is an empty map, a malformed line is skipped. */
export async function readUsageJournalSessions(
  dir: string = usageJournalDir(),
): Promise<Map<string, UsageJournalSession>> {
  let names: string[]
  try {
    names = (await readdir(dir)).filter(isJournalFile).sort()
  } catch {
    return new Map()
  }
  const seenEventIds = new Set<string>()
  const sessions = new Map<string, UsageJournalSession>()
  for (const name of names) {
    const records = await readDayFile(join(dir, name))
    for (const record of records) {
      if (seenEventIds.has(record.eventId)) continue
      seenEventIds.add(record.eventId)
      let session = sessions.get(record.sessionId)
      if (!session) {
        session = { sessionId: record.sessionId, snapshots: [], latestTsMs: 0 }
        sessions.set(record.sessionId, session)
      }
      session.snapshots.push(record.snapshot)
      if (record.tsMs > session.latestTsMs) session.latestTsMs = record.tsMs
      if (record.harness !== undefined) session.harness = record.harness
    }
  }
  return sessions
}
