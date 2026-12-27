/**
 * The usage JOURNAL — one append-only JSONL record per durable
 * `usage_snapshot` write, outside the per-session transcripts.
 *
 * Layout: `<agentproto home>/usage/records-<YYYY-MM-DD>.jsonl`, one file per
 * day of WRITING (not per day measured), append-only, one JSON object per line,
 * in write order. A line is handed to the kernel before {@link appendUsageJournal}
 * returns: the append is synchronous (`appendFileSync`, i.e. `O_APPEND`), so a
 * caller that returns has already queued the bytes. Durability past the page
 * cache (an `fsync` knob) is deliberately NOT part of this module yet — see the
 * PR that introduced it.
 *
 * Why a separate journal at all: transcripts are per session and are the
 * session's own record. The journal is the single ordered stream of usage
 * events across every session on the machine, which is what a later exporter
 * (and an index build) needs without walking thousands of directories.
 *
 * WHAT IS NEVER WRITTEN HERE: no prompt text, no output text, no tool
 * arguments, no credentials, no environment. Only identity (ids), the
 * attribution the descriptor already carries, and the cumulative counters —
 * see {@link UsageJournalRecord}. The record is built by whitelist: every field
 * is copied explicitly, so a new field on the descriptor or the usage payload
 * cannot leak into the journal by accident.
 *
 * Identity: {@link usageJournalId} is this INSTALLATION's id, created on first
 * use and persisted next to the records. It lives under the agentproto home,
 * which is per-install state — it is never baked into a sandbox/box image, so
 * two installations of the same image still journal under distinct ids. It is
 * part of `eventId`, which makes a record stable across a re-read while still
 * being unique per installation.
 *
 * Failure is counted, never swallowed silently: a write that throws bumps
 * {@link usageJournalHealth}'s `failed` counter and records the last error,
 * and that snapshot is exposed on the usage rollup (`journalHealth`) so a
 * persistently failing journal is visible from the same surface that reports
 * spend. Nothing here throws at the caller: losing a journal line must never
 * cost a turn.
 */

import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"
import type { SessionUsage } from "./usage.js"

/** Version tag on every record — a consumer reads this before anything else. */
export const USAGE_JOURNAL_SCHEMA = "agentproto/usage/v1"

/** The descriptor fields a record copies. Narrow on purpose: the journal takes
 *  no dependency on the whole `SessionDescriptor`, so the writer cannot start
 *  copying something else by accident. */
export interface UsageJournalDescriptor {
  parentSessionId?: string
  depth?: number
  /** The auth profile the session bills — `profileRef`, never a credential. */
  accessProfile?: { profileRef: string }
  /** The named account slot, when the session was spawned through one. */
  accessSlot?: string
  harness?: string
  adapterSlug?: string
  workspaceSlug?: string
}

/** Cumulative cost and volume counters projected from the `usage_snapshot` line
 *  (cumulative, not per-turn — see the rollup's pin 1). Money is a DECIMAL
 *  STRING in the journal: JSON floats lose precision and `1e-7` is not an
 *  amount a ledger reader wants. */
export interface UsageJournalUsage {
  costUsd?: string
  paidCostUsd?: string
  tokensIn?: number
  tokensOut?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  outputIncludesReasoning?: boolean
  textTokens?: number
  genWallTokens?: number
  genWallMs?: number
  textWallTokens?: number
  textWallMs?: number
  reasoningWallTokens?: number
  reasoningWallMs?: number
  turns?: number
  toolCalls?: number
  durationMs?: number
  contextSize?: number
  contextUsed?: number
}

/** One journal line. */
export interface UsageJournalRecord {
  schema: typeof USAGE_JOURNAL_SCHEMA
  /** `<journalId>:<sessionId>:<transcriptSeq>` — stable across a re-read of
   *  the same record, distinct across installations. */
  eventId: string
  /** Dense and increasing within the journal (across day files). */
  seq: number
  ts: string
  /** `seq` of the `usage_snapshot` line this record mirrors in the session's
   *  own `events.jsonl`. */
  transcriptSeq: number
  sessionId: string
  parentSessionId?: string
  depth?: number
  account?: string
  harness?: string
  workspace?: string
  model?: string
  billing?: string
  source: string
  usage: UsageJournalUsage
}

/** How the journal is doing, as last seen by this process. */
export interface UsageJournalHealth {
  /** Records successfully appended since the process started. */
  written: number
  /** Appends that threw; each one also set `lastError`. */
  failed: number
  lastError?: string
  lastErrorAt?: string
}

const health: UsageJournalHealth = { written: 0, failed: 0 }

/** A copy of the counters — callers cannot mutate the journal's own state. */
export function usageJournalHealth(): UsageJournalHealth {
  return { ...health }
}

/** Where the journal lives: per-install state under the agentproto home. */
export function usageJournalDir(): string {
  return join(agentprotoHome(), "usage")
}

/** The day file a record with `ts` belongs to (write day, not measured day). */
export function usageJournalPath(ts: string): string {
  return join(usageJournalDir(), `records-${ts.slice(0, 10)}.jsonl`)
}

const JOURNAL_FILE_RE = /^records-\d{4}-\d{2}-\d{2}\.jsonl$/

let cachedJournalId: string | undefined

/**
 * This installation's journal id, created on first use and persisted in
 * `journal-id` beside the records. Two processes racing on a fresh install
 * cannot mint two ids: creation is `wx` (exclusive), and the loser re-reads the
 * winner's file.
 *
 * An EMPTY or unreadable `journal-id` file (a crash between create and write, a
 * truncated copy) is repaired rather than left to poison the journal forever:
 * `wx` throws `EEXIST` on it, so that path replaces the file's contents in
 * place instead of rethrowing on every append.
 */
export function usageJournalId(): string {
  if (cachedJournalId !== undefined) return cachedJournalId
  const path = join(usageJournalDir(), "journal-id")
  const existing = readExistingId(path)
  if (existing !== undefined) {
    cachedJournalId = existing
    return existing
  }
  const created = `jrn_${randomUUID()}`
  mkdirSync(usageJournalDir(), { recursive: true })
  try {
    writeFileSync(path, created + "\n", { flag: "wx" })
    cachedJournalId = created
    return created
  } catch (error) {
    // Someone else won the race: their id is the installation's.
    const winner = readExistingId(path)
    if (winner !== undefined) {
      cachedJournalId = winner
      return winner
    }
    // The file exists but carries no id — replace it. Not `wx`: it is there.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      writeFileSync(path, created + "\n")
      cachedJournalId = created
      return created
    }
    throw error
  }
}

function readExistingId(path: string): string | undefined {
  try {
    const raw = readFileSync(path, "utf8").trim()
    return raw === "" ? undefined : raw
  } catch {
    return undefined
  }
}

/** `seq` for the next record, seeded once per process from the journal tail. */
let nextSeq: number | undefined

/**
 * Seed `seq` from the last record already on disk — dense and increasing across
 * day files, so a restart continues the stream instead of restarting at 1. Only
 * the tail of the newest file is read (a day file can be large), and a torn
 * first line of that tail is skipped by walking backwards.
 *
 * Deferred: one journal writer per home is assumed. Two daemons appending to the
 * same home would interleave `seq` values; making `seq` race-free across
 * processes needs a lock or an allocated-block scheme, which is its own change.
 */
function seedNextSeq(dir: string): number {
  const files = listJournalFiles(dir)
  for (const file of files) {
    const last = lastSeqIn(join(dir, file))
    if (last !== undefined) return last + 1
  }
  return 1
}

/** Day files, newest first. */
function listJournalFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter(name => JOURNAL_FILE_RE.test(name))
      .sort()
      .reverse()
  } catch {
    return []
  }
}

function lastSeqIn(file: string): number | undefined {
  const TAIL_BYTES = 8 * 1024
  try {
    const size = statSync(file).size
    if (size === 0) return undefined
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    const fd = openSync(file, "r")
    try {
      readSync(fd, buffer, 0, length, size - length)
    } finally {
      closeSync(fd)
    }
    const lines = buffer.toString("utf8").split("\n")
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim()
      if (!line) continue
      try {
        const parsed = JSON.parse(line) as { seq?: unknown }
        if (typeof parsed.seq === "number") return parsed.seq
      } catch {
        // Torn line (the tail starts mid-record) — keep walking backwards.
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Drop the process-local caches and counters. Tests, and a caller that just
 *  rewrote the store. */
export function resetUsageJournalState(): void {
  cachedJournalId = undefined
  nextSeq = undefined
  health.written = 0
  health.failed = 0
  delete health.lastError
  delete health.lastErrorAt
}

/**
 * `18.421` / `0.0000001` — plain decimal notation, twelve decimals of
 * resolution, trailing zeros trimmed (a decimal point always remains). Twelve
 * keeps sub-microdollar amounts (a single cheap turn on a small model) from
 * rounding away to `0`, and fixed notation never produces `1e-7`, which no
 * amount reader accepts. A value that is not a finite number is OMITTED rather
 * than written as `NaN`/`Infinity`.
 */
function decimalString(value: number): string | undefined {
  if (!Number.isFinite(value)) return undefined
  const fixed = value.toFixed(12)
  const trimmed = fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, ".0") : fixed
  return trimmed
}

function usageBlock(usage: SessionUsage): UsageJournalUsage {
  const block: UsageJournalUsage = {}
  const cost = usage.costUsd !== undefined ? decimalString(usage.costUsd) : undefined
  if (cost !== undefined) block.costUsd = cost
  const paid = usage.paidCostUsd !== undefined ? decimalString(usage.paidCostUsd) : undefined
  if (paid !== undefined) block.paidCostUsd = paid
  if (usage.tokensIn !== undefined) block.tokensIn = usage.tokensIn
  if (usage.tokensOut !== undefined) block.tokensOut = usage.tokensOut
  if (usage.cacheReadTokens !== undefined) block.cacheReadTokens = usage.cacheReadTokens
  if (usage.cacheWriteTokens !== undefined) block.cacheWriteTokens = usage.cacheWriteTokens
  if (usage.reasoningTokens !== undefined) block.reasoningTokens = usage.reasoningTokens
  if (usage.outputIncludesReasoning !== undefined) block.outputIncludesReasoning = usage.outputIncludesReasoning
  if (usage.textTokens !== undefined) block.textTokens = usage.textTokens
  if (usage.genWallTokens !== undefined) block.genWallTokens = usage.genWallTokens
  if (usage.genWallMs !== undefined) block.genWallMs = usage.genWallMs
  if (usage.textWallTokens !== undefined) block.textWallTokens = usage.textWallTokens
  if (usage.textWallMs !== undefined) block.textWallMs = usage.textWallMs
  if (usage.reasoningWallTokens !== undefined) block.reasoningWallTokens = usage.reasoningWallTokens
  if (usage.reasoningWallMs !== undefined) block.reasoningWallMs = usage.reasoningWallMs
  if (usage.turns !== undefined) block.turns = usage.turns
  if (usage.toolCalls !== undefined) block.toolCalls = usage.toolCalls
  if (usage.durationMs !== undefined) block.durationMs = usage.durationMs
  if (usage.contextSize !== undefined) block.contextSize = usage.contextSize
  if (usage.contextUsed !== undefined) block.contextUsed = usage.contextUsed
  return block
}

/**
 * Append one record. Never throws: a failed append is counted in
 * {@link usageJournalHealth} and reported on the rollup, because losing a
 * journal line must not cost the turn that produced it.
 *
 * `ts` and `transcriptSeq` come from the `usage_snapshot` line this record
 * mirrors, so the journal and the transcript agree on when a snapshot happened
 * and which line it was.
 */
export function appendUsageJournal(input: {
  sessionId: string
  transcriptSeq: number
  ts: string
  usage: SessionUsage
  descriptor?: UsageJournalDescriptor
}): void {
  try {
    const dir = usageJournalDir()
    const journalId = usageJournalId()
    if (nextSeq === undefined) nextSeq = seedNextSeq(dir)
    // Advance `seq` only once the line is ON DISK: a failed append must not
    // burn a number, or "dense and increasing" would be a lie after any error.
    const seq = nextSeq
    const record = buildRecord(input, journalId, seq)
    appendFileSync(usageJournalPath(input.ts), JSON.stringify(record) + "\n", { flag: "a" })
    nextSeq = seq + 1
    health.written += 1
  } catch (error) {
    health.failed += 1
    health.lastError = error instanceof Error ? error.message : String(error)
    health.lastErrorAt = new Date().toISOString()
  }
}

/** Build the record by WHITELIST — see the module docblock. */
function buildRecord(
  input: {
    sessionId: string
    transcriptSeq: number
    ts: string
    usage: SessionUsage
    descriptor?: UsageJournalDescriptor
  },
  journalId: string,
  seq: number,
): UsageJournalRecord {
  const { sessionId, transcriptSeq, ts, usage } = input
  const desc = input.descriptor
  const account = desc?.accessProfile?.profileRef ?? desc?.accessSlot
  const harness = desc?.harness ?? desc?.adapterSlug
  return {
    schema: USAGE_JOURNAL_SCHEMA,
    eventId: `${journalId}:${sessionId}:${transcriptSeq}`,
    seq,
    ts,
    transcriptSeq,
    sessionId,
    ...(desc?.parentSessionId !== undefined ? { parentSessionId: desc.parentSessionId } : {}),
    ...(desc?.depth !== undefined ? { depth: desc.depth } : {}),
    ...(account !== undefined ? { account } : {}),
    ...(harness !== undefined ? { harness } : {}),
    ...(desc?.workspaceSlug !== undefined ? { workspace: desc.workspaceSlug } : {}),
    ...(usage.model !== undefined ? { model: usage.model } : {}),
    ...(usage.billing !== undefined ? { billing: usage.billing } : {}),
    source: usage.source,
    usage: usageBlock(usage),
  }
}
