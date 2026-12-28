/**
 * `usage import` backend: backfill the local usage journal from the durable
 * `usage_snapshot` records already written in every session's transcript.
 *
 * The journal is the ordered stream newer surfaces read; history written
 * before the journal existed (or after a missing line) is imported from the
 * transcripts without rewriting either store. Each transcript snapshot maps
 * to the same `eventId` (`journalId:sessionId:transcriptSeq`) the live writer
 * would have minted, so re-running the import skips every record already
 * present and never duplicates one.
 *
 * Records are appended into the day file of the IMPORT instant (the journal
 * layout is one file per day of writing), while each record keeps the
 * snapshot's own `ts` and `transcriptSeq`. The descriptor sidecar, when
 * present, supplies the attribution the live writer copies (parent, depth,
 * account, harness, workspace); `accessSlot` is not persisted in the sidecar,
 * so a slot-only session imports without an `account`.
 *
 * Forgotten sessions (`.forgotten` in the session dir) are skipped, matching
 * the rollup. Like `appendUsageJournal` itself, this assumes ONE journal
 * writer per home: stop a running daemon before importing (the CLI refuses
 * while a daemon is found) so live appends and imported `seq` values cannot
 * interleave.
 */

import { createReadStream, type Dirent } from "node:fs"
import { access, readdir } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"

import { isForgottenSession, sessionDescriptorFromIndexEntry } from "../sessions/cold-list.js"
import { readSessionIndex } from "../sessions/index-store.js"
import { defaultTranscriptBaseDir, sessionEventsPath } from "../transcripts/transcript-writer.js"
import type { SessionUsage, UsageBilling, UsageSource } from "./usage.js"
import {
  appendUsageJournal,
  invalidateUsageJournalComplete,
  markUsageJournalComplete,
  usageJournalDir,
  usageJournalHealth,
  usageJournalId,
  type UsageJournalDescriptor,
} from "./usage-journal.js"

const JOURNAL_FILE_RE = /^records-\d{4}-\d{2}-\d{2}\.jsonl$/

export interface UsageImportResult {
  /** Session directories whose transcript was opened. */
  sessionsScanned: number
  /** Valid `usage_snapshot` records found in those transcripts. */
  snapshotsFound: number
  /** Records appended to the journal by this run. */
  imported: number
  /** Records already present in the journal (matched by `eventId`). */
  alreadyPresent: number
  /** Snapshot-looking lines skipped as invalid. */
  invalid: number
  /** Appends that failed (also counted by the journal health). */
  failed: number
  /** Sources the pass could not read: a transcript (missing is not unreadable),
   *  or the sessions directory itself when it could not even be listed. Any one
   *  of them means the pass cannot prove the journal complete. */
  unreadable: number
  /** Snapshot lines the rollup counts and the journal could not represent (no
   *  integer `seq`, unparseable `ts`), so this pass could not journal them. */
  diverged: number
}

export interface UsageImportOptions {
  /** Transcript root; defaults to the configured sessions dir. */
  transcriptBaseDir?: string
  /** ISO timestamp used as the journal day file name; defaults to now. */
  writtenAt?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function isSource(value: unknown): value is UsageSource {
  return value === "adapter" || value === "computed" || value === "no-pricing" || value === "none"
}

function isBilling(value: unknown): value is UsageBilling {
  return value === "subscription" || value === "api-key" || value === "free" || value === "unknown"
}

/** Project one parsed `usage_snapshot` transcript line to `SessionUsage` by
 *  whitelist, mirroring what `recordUsageSnapshot` writes. */
function usageFromSnapshot(raw: Record<string, unknown>): SessionUsage | undefined {
  if (!isSource(raw.source)) return undefined
  const usage: SessionUsage = { source: raw.source }
  if (typeof raw.model === "string") usage.model = raw.model
  const costUsd = finiteNumber(raw.costUsd)
  if (costUsd !== undefined) usage.costUsd = costUsd
  const paidCostUsd = finiteNumber(raw.paidCostUsd)
  if (paidCostUsd !== undefined) usage.paidCostUsd = paidCostUsd
  const numeric = [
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
  ] as const
  for (const key of numeric) {
    const value = finiteNumber(raw[key])
    if (value !== undefined) usage[key] = value
  }
  if (typeof raw.outputIncludesReasoning === "boolean") {
    usage.outputIncludesReasoning = raw.outputIncludesReasoning
  }
  if (isBilling(raw.billing)) usage.billing = raw.billing
  return usage
}

/** Best-effort attribution from the session's `index.json` sidecar. */
function journalDescriptorFor(sessionId: string, baseDir: string): UsageJournalDescriptor | undefined {
  const entry = readSessionIndex(sessionId, baseDir)
  if (!entry) return undefined
  const desc = sessionDescriptorFromIndexEntry(entry)
  return {
    ...(desc.parentSessionId !== undefined ? { parentSessionId: desc.parentSessionId } : {}),
    ...(desc.depth !== undefined ? { depth: desc.depth } : {}),
    ...(desc.accessProfile?.profileRef !== undefined
      ? { accessProfile: { profileRef: desc.accessProfile.profileRef } }
      : {}),
    // The index sidecar does not persist `accessSlot`; a slot-only session
    // imports without an `account` rather than guessing one.
    ...(desc.harness !== undefined ? { harness: desc.harness } : {}),
    ...(desc.adapterSlug !== undefined ? { adapterSlug: desc.adapterSlug } : {}),
    ...(desc.workspaceSlug !== undefined ? { workspaceSlug: desc.workspaceSlug } : {}),
  }
}

async function readExistingEventIds(dir: string): Promise<Set<string>> {
  const ids = new Set<string>()
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ids
    throw error
  }
  const names = entries
    .filter(entry => entry.isFile() && JOURNAL_FILE_RE.test(entry.name))
    .map(entry => entry.name)
  for (const name of names) {
    const rl = createInterface({
      input: createReadStream(join(dir, name), { encoding: "utf8" }),
      crlfDelay: Infinity,
    })
    try {
      for await (const line of rl) {
        if (!line.includes("eventId")) continue
        try {
          const parsed = JSON.parse(line) as unknown
          if (isRecord(parsed) && typeof parsed.eventId === "string") ids.add(parsed.eventId)
        } catch {
          // Torn or malformed line — skipped; the import never rewrites it.
        }
      }
    } catch (error) {
      // An unreadable existing journal cannot prove deduplication: fail the
      // import instead of appending records that may already be there.
      throw new Error(
        `cannot read usage journal file ${name}: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      rl.close()
    }
  }
  return ids
}

/** Everything one import pass shares between transcripts. */
interface ImportPass {
  transcriptBaseDir: string
  writtenAt: string
  journalId: string
  /** `eventId`s already in the journal, grown as this pass appends. */
  existing: Set<string>
  result: UsageImportResult
}

/** The session directories worth importing, in a stable (lexicographic) order —
 *  the order a resumable pass can be cut into chunks on. */
export async function listImportableSessions(
  transcriptBaseDir?: string,
): Promise<string[] | undefined> {
  const baseDir = transcriptBaseDir ?? defaultTranscriptBaseDir()
  let entries: Dirent[]
  try {
    entries = await readdir(baseDir, { withFileTypes: true })
  } catch (error) {
    // No transcript root is an empty store (a fresh install has nothing to
    // journal). Anything else — EACCES, EIO, a dangling mount — means this pass
    // saw none of the store, which is NOT the same as a store with nothing in
    // it: the caller must not call the journal complete over it.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined
  }
  return entries
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
}

function newResult(): UsageImportResult {
  return {
    sessionsScanned: 0,
    snapshotsFound: 0,
    imported: 0,
    alreadyPresent: 0,
    invalid: 0,
    failed: 0,
    unreadable: 0,
    diverged: 0,
  }
}

async function openPass(transcriptBaseDir: string, writtenAt: string): Promise<ImportPass> {
  return {
    transcriptBaseDir,
    writtenAt,
    journalId: usageJournalId(),
    existing: await readExistingEventIds(usageJournalDir()),
    result: newResult(),
  }
}

/**
 * Import one transcript's missing snapshots into the journal. Returns `true`
 * when the transcript was read to the end without an I/O error (the caller
 * needs that to know whether a pass may be called complete).
 */
async function importSessionTranscript(pass: ImportPass, sessionId: string): Promise<boolean> {
  const { transcriptBaseDir, result } = pass
  if (isForgottenSession(sessionId, transcriptBaseDir)) return true
  const eventsPath = sessionEventsPath(sessionId, transcriptBaseDir)
  try {
    await access(eventsPath)
  } catch (error) {
    // A session without a transcript is not a failure. Anything else (EACCES,
    // EIO, a dangling mount) means this session's snapshots were NOT journaled,
    // so the pass cannot claim to be complete.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
    result.unreadable += 1
    return false
  }
  result.sessionsScanned += 1
  const descriptor = journalDescriptorFor(sessionId, transcriptBaseDir)
  const rl = createInterface({
    input: createReadStream(eventsPath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  })
  try {
    for await (const line of rl) {
      if (!line.includes("usage_snapshot")) continue
      let raw: unknown
      try {
        raw = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRecord(raw) || raw.kind !== "usage_snapshot") continue
      const usage = usageFromSnapshot(raw)
      if (!usage) {
        // No money, no tokens: this line contributes nothing to any rollup, so
        // skipping it cannot move a total.
        result.invalid += 1
        continue
      }
      // The importer needs an integer `seq` (it is part of the `eventId`) and a
      // parseable `ts`. The TRANSCRIPT reader needs neither, so a line rejected
      // here is a snapshot the rollup counts and the journal does not hold: the
      // pass must not be called complete over it.
      if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq)) {
        result.invalid += 1
        result.diverged += 1
        continue
      }
      if (typeof raw.ts !== "string" || Number.isNaN(Date.parse(raw.ts))) {
        result.invalid += 1
        result.diverged += 1
        continue
      }
      result.snapshotsFound += 1
      const eventId = `${pass.journalId}:${sessionId}:${raw.seq}`
      if (pass.existing.has(eventId)) {
        result.alreadyPresent += 1
        continue
      }
      pass.existing.add(eventId)
      // The append's own verdict: `health.written` grows before the fsync, so a
      // failed fsync or close used to read as success here — and would re-stamp
      // a marker that same failure had just retracted.
      const appended = appendUsageJournal({
        sessionId,
        transcriptSeq: raw.seq,
        ts: raw.ts,
        writtenAt: pass.writtenAt,
        usage,
        ...(descriptor ? { descriptor } : {}),
      })
      if (appended) result.imported += 1
      else result.failed += 1
    }
    return true
  } catch {
    // A read error mid-transcript keeps the records imported so far, and the
    // pass is not clean: the caller must not call the journal complete. The
    // snapshots this session had after the failure point are missing.
    result.unreadable += 1
    return false
  } finally {
    rl.close()
  }
}

/**
 * Walk every session transcript under `transcriptBaseDir` and append the
 * `usage_snapshot` lines not yet in the journal. Replayable: a second run
 * appends nothing. Never modifies a transcript or an existing journal line. A
 * pass that ends clean stamps `usage/.complete-through`; any other outcome
 * retracts it.
 *
 * A chunked caller does the same work in slices, with the same accounting; this
 * stays the all-at-once form behind `agentproto usage import`.
 */
export async function importUsageJournal(opts?: UsageImportOptions): Promise<UsageImportResult> {
  const transcriptBaseDir = opts?.transcriptBaseDir ?? defaultTranscriptBaseDir()
  let pass: ImportPass
  let clean = true
  try {
    // Inside the try like everything else: a pass that cannot even read the
    // journal's existing ids has proved nothing, so the claim goes too.
    pass = await openPass(transcriptBaseDir, opts?.writtenAt ?? new Date().toISOString())
    const sessionIds = await listImportableSessions(transcriptBaseDir)
    if (sessionIds === undefined) {
      // The store could not be listed: this pass cannot prove anything.
      pass.result.unreadable += 1
      clean = false
    } else {
      for (const sessionId of sessionIds) {
        if (!(await importSessionTranscript(pass, sessionId))) clean = false
      }
    }
  } catch (error) {
    // An unexpected failure (a journal day file it cannot read, say) leaves the
    // journal in an unknown state: the claim goes before the error propagates.
    invalidateUsageJournalComplete()
    throw error
  }
  // A clean pass means the journal now holds every snapshot that existed when
  // it ran: from here on a reader may serve a rollup from it alone. A pass with
  // a failed append, an unreadable transcript or a snapshot it could not
  // represent proves nothing — and since any earlier marker described a journal
  // this run may just have left incomplete, that marker goes too. Retracting is
  // what makes the claim survive a restart: the failure counters do not.
  if (pass.result.failed === 0 && pass.result.unreadable === 0 && pass.result.diverged === 0 && clean) {
    markUsageJournalComplete(pass.writtenAt)
  } else {
    invalidateUsageJournalComplete()
  }
  return pass.result
}
/** The sessions one chunk of the background backfill covers. */
export interface UsageImportChunkOptions {
  transcriptBaseDir?: string
  /** Resume after this session id (exclusive); `undefined` starts a pass. */
  after?: string
  /** Sessions per chunk. */
  limit: number
  writtenAt?: string
}

export interface UsageImportChunkResult {
  /** Session ids the chunk walked over, in order. */
  sessionIds: string[]
  /** Where the next chunk resumes (the last id walked, or `after`). */
  nextAfter?: string
  /** No session id sorts after this chunk: the pass is over. */
  done: boolean
  /** No transcript in this chunk failed to read. */
  clean: boolean
  result: UsageImportResult
}

/**
 * One slice of a whole-store backfill: the next `limit` session directories
 * after `after`, in the same lexicographic order, so a pass can be stopped and
 * picked up later without redoing work or skipping a session. A session created
 * after the cursor passed its place is not lost — it is journaled live as it
 * runs; the next full pass (the cursor is dropped when one ends) picks up
 * anything a crashed run left behind.
 */
export async function importUsageJournalChunk(opts: UsageImportChunkOptions): Promise<UsageImportChunkResult> {
  const transcriptBaseDir = opts.transcriptBaseDir ?? defaultTranscriptBaseDir()
  const all = await listImportableSessions(transcriptBaseDir)
  const after = opts.after
  const pass = await openPass(transcriptBaseDir, opts.writtenAt ?? new Date().toISOString())
  if (all === undefined) {
    // Unlistable store: nothing walked, and nothing proven.
    pass.result.unreadable += 1
    return {
      sessionIds: [],
      ...(after !== undefined ? { nextAfter: after } : {}),
      done: true,
      clean: false,
      result: pass.result,
    }
  }
  const remaining = after === undefined ? all : all.filter(id => id > after)
  const sessionIds = remaining.slice(0, Math.max(1, opts.limit))
  let clean = true
  for (const sessionId of sessionIds) {
    if (!(await importSessionTranscript(pass, sessionId))) clean = false
  }
  if (pass.result.diverged > 0) clean = false
  const last = sessionIds[sessionIds.length - 1]
  return {
    sessionIds,
    ...(last !== undefined ? { nextAfter: last } : after !== undefined ? { nextAfter: after } : {}),
    done: remaining.length <= sessionIds.length,
    clean,
    result: pass.result,
  }
}
