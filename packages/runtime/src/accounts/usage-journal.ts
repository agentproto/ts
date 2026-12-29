/**
 * The usage JOURNAL — one append-only JSONL record per durable
 * `usage_snapshot` write, outside the per-session transcripts.
 *
 * Layout: `<agentproto home>/usage/records-<YYYY-MM-DD>.jsonl`, one file per
 * day of WRITING (not per day measured), append-only, one JSON object per line,
 * in write order. A line is handed to the kernel before {@link appendUsageJournal}
 * returns: the append is synchronous (`openSync` + `writeSync`, i.e. `O_APPEND`),
 * so a caller that returns has already queued the bytes and a process kill does
 * not lose them. Durability past a machine crash is opt-in through
 * {@link setUsageJournalFsync} (`usage.journal.fsync: true`), which fsyncs each
 * record before returning.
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
 * Completeness is a separate claim from the records themselves. A journal can
 * be missing a session's EARLIER snapshots (written before the journal existed,
 * before the last backfill) and no record says so — so a reader may only serve a
 * rollup from the journal alone once a complete import has stamped
 * `usage/.complete-through` through {@link markUsageJournalComplete}. Until then
 * (`usageJournalCompleteThrough()` returns `undefined`) the transcript stays the
 * source of the numbers.
 *
 * Failure is counted, never swallowed silently: a write that throws bumps
 * {@link usageJournalHealth}'s `failed` counter and records the last error,
 * and that snapshot is exposed on the usage rollup (`journalHealth`) so a
 * persistently failing journal is visible from the same surface that reports
 * spend. Nothing here throws at the caller: losing a journal line must never
 * cost a turn.
 */

import { openPrivateAppendSync, writeFileDurableSync } from "../durable-file.js"
import { accessSync, closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"
import type { SessionUsage } from "./usage.js"

/** Version tag on every record — a consumer reads this before anything else.
 *
 *  v2 (this one) makes the record a FAITHFUL projection of its `usage_snapshot`
 *  line: money round-trips through `decimalString` without losing a digit, so a
 *  reader can serve a rollup from the journal alone and get the same numbers the
 *  transcript would produce. v1 wrote money at twelve decimals, which dropped
 *  the last digits of a double (`0.1213908` where the transcript holds
 *  `0.12139080000000001`); a v1 record therefore cannot be trusted to the last
 *  unit and its session is still read from the transcript. */
export const USAGE_JOURNAL_SCHEMA = "agentproto/usage/v2"

/** The previous record version, still read (files written before v2 exist on
 *  every installation that predates it) but never used to serve a rollup: see
 *  {@link USAGE_JOURNAL_SCHEMA}. */
export const USAGE_JOURNAL_SCHEMA_V1 = "agentproto/usage/v1"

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
  /** Set on a batch job's usage line (there is no session transcript). */
  batchJobId?: string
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
  /** Records whose full line was written to the day file since the process started. */
  written: number
  /** Append attempts that threw; each one also set `lastError`. A throw after
   *  the line reached the file (a failed `fsync` or close) increments both. */
  failed: number
  lastError?: string
  lastErrorAt?: string
}

const health: UsageJournalHealth = { written: 0, failed: 0 }

/** Whether every append fsyncs the day file before returning (`usage.journal.fsync`). */
let fsyncEnabled = false

/** Turn the per-record fsync on or off (daemon boot reads the config key). */
export function setUsageJournalFsync(enabled: boolean): void {
  fsyncEnabled = enabled
}

/** A copy of the counters — callers cannot mutate the journal's own state. */
export function usageJournalHealth(): UsageJournalHealth {
  return { ...health }
}

/** Companion file recording that a COMPLETE import finished: every
 *  `usage_snapshot` line that existed at that instant is in the journal. It is
 *  the only thing that lets a reader serve a rollup from the journal alone — a
 *  journal can be missing a session's earlier snapshots (written before the
 *  journal existed, or before the last import), and nothing inside the records
 *  says so.
 *
 *  The claim is RETRACTABLE: a failed append or an import pass that could not
 *  journal everything deletes this file (see
 *  {@link invalidateUsageJournalComplete}). A claim that outlived the state it
 *  described is worse than no claim at all — it would serve a total that is
 *  quietly missing a snapshot. */
const JOURNAL_COMPLETE_FILE = ".complete-through"

/** Record that everything up to `at` is journaled. Best effort: a journal that
 *  cannot be marked simply keeps serving the rollup from transcripts. */
export function markUsageJournalComplete(at: string = new Date().toISOString()): void {
  try {
    writeFileDurableSync(join(usageJournalDir(), JOURNAL_COMPLETE_FILE), `${at}\n`)
  } catch {
    // Not marking is safe: readers keep falling back to transcripts.
  }
}

/**
 * Take the claim back. Called where the journal may now be missing a line: an
 * append that threw, or an import pass that could not journal every snapshot.
 *
 * The retraction is a FILE deletion on purpose: `usageJournalHealth` is
 * process-local, so a failed write in a previous daemon run is invisible after
 * a restart. Without this, that restart would find `health.failed === 0` and
 * the old marker on disk, and serve a session whose last snapshots never made
 * it — silently, with no transcript fallback. Deleting the marker cannot be
 * lost the same way.
 */
export function invalidateUsageJournalComplete(): void {
  const path = join(usageJournalDir(), JOURNAL_COMPLETE_FILE)
  try {
    unlinkSync(path)
    return
  } catch (error) {
    // Nothing to retract.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    // The marker is still there and still readable: a read-only store is exactly
    // the failure that makes appends fail in the first place. Truncating is the
    // one retraction a write-only-permission directory still allows, and it is
    // what makes `usageJournalCompleteThrough` stop trusting the file.
    try {
      writeFileSync(path, "", "utf8")
      return
    } catch {
      // Neither. The read side has to defend itself: see the writability check
      // in `usageJournalCompleteThrough`.
    }
  }
  health.lastError = "usage journal marker could not be retracted"
  health.lastErrorAt = new Date().toISOString()
}

/** Instant of the last complete import, or `undefined` when the journal was
 *  never proven complete. This does not check that the journal is not STALE
 *  (sessions appended to since then): those writes are journaled live by the
 *  same call that writes the transcript line. */
export function usageJournalCompleteThrough(): number | undefined {
  const dir = usageJournalDir()
  try {
    // A marker only means something on a journal this process could have
    // retracted. On a read-only store the retraction of a failed append cannot
    // happen, so the claim cannot be trusted: fall back to transcripts rather
    // than serve a journal nobody can correct.
    accessSync(dir, constants.W_OK)
    const raw = readFileSync(join(dir, JOURNAL_COMPLETE_FILE), "utf8").trim()
    const ms = Date.parse(raw)
    return Number.isNaN(ms) ? undefined : ms
  } catch {
    return undefined
  }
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
    writeFileSync(path, created + "\n", { flag: "wx", mode: 0o600 })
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
      writeFileDurableSync(path, created + "\n")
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
 *  rewrote the store. Leaves the configured `fsync` knob alone. */
export function resetUsageJournalState(): void {
  cachedJournalId = undefined
  nextSeq = undefined
  health.written = 0
  health.failed = 0
  delete health.lastError
  delete health.lastErrorAt
}

/** Directory fsync is unsupported on some platforms/filesystems (Windows);
 *  those report EINVAL/EPERM/EISDIR and the file fsync is the best available
 *  guarantee there. */
function isDirSyncUnsupported(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === "EINVAL" || code === "EPERM" || code === "EISDIR" || code === "ENOTSUP"
}

/** Fsync the parent directory so a newly created day file's entry survives a
 *  machine crash. */
function fsyncParentDirectory(filePath: string): void {
  try {
    const dfd = openSync(dirname(filePath), "r")
    try {
      fsyncSync(dfd)
    } finally {
      closeSync(dfd)
    }
  } catch (error) {
    if (!isDirSyncUnsupported(error)) throw error
  }
}

/**
 * `18.421` / `0.0000001` — plain decimal notation, in the FEWEST decimals that
 * still read back as the very same `number`, with a decimal point always
 * present.
 *
 * Round-tripping is the point: `${value}` is the shortest exact form but spells
 * small amounts `1e-7`, which no amount reader wants, while a fixed number of
 * decimals is readable but truncates (`toFixed(12)` turns
 * `0.12139080000000001` into `0.1213908`). So: the smallest `d` for which
 * `Number(value.toFixed(d)) === value`, searched from 0 up. Every double has one
 * within 17 decimals, and the search stops at 20: `toFixed` accepts up to 100,
 * so past 20 it only spends time.
 *
 * Neither fallback spells a number exponentially. At or above `1e21` the value
 * is an integer by definition, so its exact `BigInt` digits are written (`1e21`
 * becomes `1000000000000000000000.0`). Below `1e-20` no decimal form reads back
 * as that double, and the amount is written as a plain `0.0` rather than as
 * `1e-21` — it is under the smallest unit any account can bill. A value that is
 * not a finite number is OMITTED rather than written as `NaN`/`Infinity`.
 */
function decimalString(value: number): string | undefined {
  if (!Number.isFinite(value)) return undefined
  // 20 is the cap because no double needs more than 17 decimals to round-trip
  // and `toFixed` accepts up to 100: past 20 the search only spends time.
  for (let digits = 0; digits <= 20; digits++) {
    const fixed = value.toFixed(digits)
    // `toFixed` switches to exponential notation at or above 1e21; the loop is
    // only useful while it renders plain decimals.
    if (fixed.includes("e")) break
    if (Number(fixed) === value) return fixed.includes(".") ? fixed : `${fixed}.0`
  }
  // Neither branch may spell an amount exponentially — a ledger reader that
  // parses decimal notation would read `1e-21` as 0 and `1e+21` as garbage.
  if (Math.abs(value) >= 1e21) {
    // Integral by definition at this magnitude, so BigInt renders it exactly.
    return `${BigInt(value).toString()}.0`
  }
  // Below 1e-20 there is no decimal form that reads back as this double; the
  // amount is under the smallest unit any account can bill, so it is written
  // as a plain zero rather than as an exponential one-hundredth of nothing.
  return "0.0"
}

const JOURNAL_NUMERIC_KEYS = [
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
] as const satisfies readonly (keyof UsageJournalUsage & keyof SessionUsage)[]

function usageBlock(usage: SessionUsage): UsageJournalUsage {
  const block: UsageJournalUsage = {}
  const cost = usage.costUsd !== undefined ? decimalString(usage.costUsd) : undefined
  if (cost !== undefined) block.costUsd = cost
  const paid = usage.paidCostUsd !== undefined ? decimalString(usage.paidCostUsd) : undefined
  if (paid !== undefined) block.paidCostUsd = paid
  if (usage.outputIncludesReasoning !== undefined) block.outputIncludesReasoning = usage.outputIncludesReasoning
  // Same finite guard as the transcript line (`pickUsageDetail`): a
  // non-finite counter is omitted, never serialized as JSON `null`.
  for (const key of JOURNAL_NUMERIC_KEYS) {
    const value = usage[key]
    if (typeof value === "number" && Number.isFinite(value)) block[key] = value
  }
  return block
}

/** Day-file timestamp for an append: `writtenAt` when it is a parseable ISO
 *  date (with a `YYYY-MM-DD` prefix), else the event `ts`. */
function journalDayTimestamp(input: { ts: string; writtenAt?: string }): string {
  const candidate = input.writtenAt
  if (
    candidate !== undefined &&
    /^\d{4}-\d{2}-\d{2}/.test(candidate) &&
    !Number.isNaN(Date.parse(candidate))
  ) {
    return candidate
  }
  return input.ts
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
  /** Day file to append to (ISO timestamp). Defaults to `ts`; an importer
   *  passes the import instant so a backfilled record lands in the day of
   *  WRITING while keeping the snapshot's own event `ts`. */
  writtenAt?: string
  usage: SessionUsage
  descriptor?: UsageJournalDescriptor
}): boolean {
  try {
    const dir = usageJournalDir()
    const journalId = usageJournalId()
    if (nextSeq === undefined) nextSeq = seedNextSeq(dir)
    // Advance `seq` only once the line is ON DISK: a failed append must not
    // burn a number, or "dense and increasing" would be a lie after any error.
    const seq = nextSeq
    const record = buildRecord(input, journalId, seq)
    const filePath = usageJournalPath(journalDayTimestamp(input))
    const existed = existsSync(filePath)
    const line = Buffer.from(JSON.stringify(record) + "\n", "utf8")
    const fd = openPrivateAppendSync(filePath)
    try {
      // `writeSync` may return a short count; loop until the whole line is in.
      let offset = 0
      while (offset < line.length) {
        const written = writeSync(fd, line, offset, line.length - offset)
        if (written <= 0) throw new Error("short write to usage journal")
        offset += written
      }
      // The full line is in the file now: the seq is spent and the record is
      // counted even if a later fsync or close throws.
      nextSeq = seq + 1
      health.written += 1
      if (fsyncEnabled) {
        fsyncSync(fd)
        if (!existed) fsyncParentDirectory(filePath)
      }
    } finally {
      closeSync(fd)
    }
    return true
  } catch (error) {
    health.failed += 1
    health.lastError = error instanceof Error ? error.message : String(error)
    health.lastErrorAt = new Date().toISOString()
    // This line may not be in the journal — or not durably — so any "the journal
    // is complete" claim is now false, and would still be false after a restart
    // because the failure counter is not persisted.
    invalidateUsageJournalComplete()
    return false
  }
}

/** One finished batch job's usage, written to the journal with
 *  `billing: "batch"` at the batch tariff. Same whitelist and failure
 *  accounting as {@link appendUsageJournal}. */
export interface BatchUsageJournalInput {
  jobId: string
  ts: string
  profileRef?: string
  model?: string
  usage: {
    costUsd: number
    tokensIn?: number
    tokensOut?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
  }
}

export function appendBatchUsageJournal(input: BatchUsageJournalInput): void {
  try {
    const dir = usageJournalDir()
    const journalId = usageJournalId()
    if (nextSeq === undefined) nextSeq = seedNextSeq(dir)
    const seq = nextSeq
    const cost = input.usage.costUsd
    const usage: UsageJournalUsage = {}
    const costString = Number.isFinite(cost) ? decimalString(cost) : undefined
    if (costString !== undefined) {
      usage.costUsd = costString
      usage.paidCostUsd = costString
    }
    if (input.usage.tokensIn !== undefined) usage.tokensIn = input.usage.tokensIn
    if (input.usage.tokensOut !== undefined) usage.tokensOut = input.usage.tokensOut
    if (input.usage.cacheReadTokens !== undefined) usage.cacheReadTokens = input.usage.cacheReadTokens
    if (input.usage.cacheWriteTokens !== undefined) usage.cacheWriteTokens = input.usage.cacheWriteTokens
    const record: UsageJournalRecord = {
      schema: USAGE_JOURNAL_SCHEMA,
      eventId: `${journalId}:batch:${input.jobId}`,
      seq,
      ts: input.ts,
      transcriptSeq: 0,
      sessionId: input.jobId,
      batchJobId: input.jobId,
      ...(input.profileRef !== undefined ? { account: input.profileRef } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      billing: "batch",
      source: "batch",
      usage,
    }
    const filePath = usageJournalPath(input.ts)
    const existed = existsSync(filePath)
    const line = Buffer.from(JSON.stringify(record) + "\n", "utf8")
    const fd = openPrivateAppendSync(filePath)
    try {
      let offset = 0
      while (offset < line.length) {
        const written = writeSync(fd, line, offset, line.length - offset)
        if (written <= 0) throw new Error("short write to usage journal")
        offset += written
      }
      nextSeq = seq + 1
      health.written += 1
      if (fsyncEnabled) {
        fsyncSync(fd)
        if (!existed) fsyncParentDirectory(filePath)
      }
    } finally {
      closeSync(fd)
    }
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
