/**
 * Shared disk-read + descriptor-join for the usage-rollup surfaces (the
 * `usage_rollup` MCP tool and the `GET /usage/rollup` REST route). Keeping the
 * collection in ONE place means the two surfaces can't drift on how they
 * enumerate sessions, resolve attribution keys, or tolerate a bad read.
 *
 * This is the impure companion to the pure `usage-rollup.ts` reducer: it
 * touches the registry (which touches disk), where the reducer stays a
 * side-effect-free fold. Surfaces call `collectSessionSnapshots` to build the
 * `SessionSnapshots[]` and hand that straight to `rollupUsage`.
 */
import { readdir, stat } from "node:fs/promises"
import { KeychainStore, listAuthProfiles, type AuthProfile, profileSlot } from "@agentproto/auth"
import type { SessionDescriptor, SessionsRegistry } from "../sessions/types.js"
import {
  COLD_TTL_MS,
  coldSessionRows,
  isForgottenSessionAsync,
  sessionDescriptorFromIndexEntry,
} from "../sessions/cold-list.js"
import {
  deriveIndexFromTranscript,
  readSessionIndexAsync,
  type SessionIndexEntry,
} from "../sessions/index-store.js"
import { defaultTranscriptBaseDir, sessionEventsPath } from "../transcripts/transcript-writer.js"
import { deriveSessionType, type SessionSnapshots, type UsageRollup, type UsageSnapshotRecord } from "./usage-rollup.js"
import {
  AnthropicRemainingQuotaReader,
  type QuotaReadableProfile,
  type RemainingQuota,
  type RemainingQuotaReader,
} from "./remaining-quota.js"
import {
  ProviderAccountCreditsReader,
  type AccountCredits,
  type AccountCreditsReader,
  type CreditReadableProfile,
  type CreditReadCtx,
} from "./credits.js"
import { usageJournalCompleteThrough, usageJournalHealth } from "./usage-journal.js"
import { readUsageJournalSessions } from "./usage-journal-read.js"
import { flushUsageSnapshotCache } from "./usage-snapshot-log.js"

/**
 * Read every `agent-cli` session's durable usage snapshots and join them with
 * the attribution keys resolved off the descriptor.
 *
 * Sessions come from TWO sources, unioned by id:
 *
 *  - the registry (authoritative — it carries the live fields: origin, harness,
 *    access profile, parent), and
 *  - the on-disk `<sessions>/<id>/index.json` sidecars the registry is not
 *    holding: another machine's sessions, rows dropped by the boot-history cap,
 *    sidecars never re-registered after a restart. Their cost was really spent,
 *    so leaving them out under-counted every total. The registry row WINS on an
 *    id collision, so a session seen from both sides counts exactly ONCE.
 *
 * The disk side depends on the caller. Without `sinceMs` (the supervisor cost
 * gate) it rides on the cold-list scan, which caches its one directory walk
 * for `COLD_TTL_MS` (30 s). With `sinceMs` (`usage_rollup` and
 * `GET /usage/rollup`, which pass their window start) it takes the swept
 * transcript mtimes, kept for the same `COLD_TTL_MS`: one `readdir` plus one
 * `stat` per session directory fills it, and every call inside the window reads
 * no directory at all. Only the sidecars of recently modified sessions are
 * parsed. Snapshots are then read per session through the SAME
 * `usage_snapshot` reader either way — an index's cumulative `costUsd` is never
 * substituted for the real snapshots, because it carries no baseline and would
 * report a session's lifetime spend as in-window.
 *
 * The journal is read FIRST, and a windowed call then skips the transcript of
 * every session it can serve alone (`journalServes`: exact records, a complete
 * import stamped in the journal, and the session provably journaled from its
 * first snapshot). Everything else keeps its transcript, so a store whose
 * journal is partial, older-versioned, or never backfilled reads exactly as it
 * did before.
 *
 * - `opts.onlyIds` — when set, keep only descriptors whose `id` is in the set
 *   (subtree scoping for a scoped orchestrator). Applied to the union, so disk
 *   rows outside the subtree stay out.
 * - `opts.sinceMs` — when set, skip sessions whose transcript was not modified
 *   at/after this epoch-ms instant (pass the rollup's window start: such a
 *   session has no in-window snapshot, so it cannot affect the result). Avoids
 *   reading every sidecar and transcript on the host for a short window.
 * - `opts.profileRef` — when set, keep only sessions whose resolved
 *   `profileRef` equals it (one-auth-profile filter). A disk row without an
 *   access profile in its sidecar is simply not matched — never guessed.
 *
 * Only `kind === "agent-cli"` sessions ever carry usage_snapshots. Archived
 * sessions are included (they still spent money). Sessions with zero snapshots
 * are skipped. A per-session read failure is tolerated — treated as no
 * snapshots (and thus skipped) — so one corrupt transcript can never throw the
 * whole rollup.
 */
export async function collectTranscriptSnapshots(
  registry: SessionsRegistry,
  opts?: {
    onlyIds?: Set<string>
    profileRef?: string
    sinceMs?: number
    skipTranscriptFor?: ReadonlySet<string>
  },
): Promise<SessionSnapshots[]> {
  // Archived sessions still spent money → includeArchived. Subtree scoping
  // (onlyIds) is applied against this full list by the caller's collectSubtree.
  const all = registry.list({ includeArchived: true }).filter(desc => desc.kind === "agent-cli")
  // Ids the registry holds, computed BEFORE any served row is dropped, so the
  // disk half still treats them as registry-owned and never re-adds one as a
  // disk-only row.
  const liveIds = new Set(all.map(desc => desc.id))
  const skip = opts?.skipTranscriptFor
  // A session the caller's journal can serve alone is dropped here, before any
  // filesystem call: no `stat`, no open, no streamed transcript for it.
  let live = skip ? all.filter(desc => !skip.has(desc.id)) : all
  let durable: SessionDescriptor[]
  if (opts?.sinceMs !== undefined) {
    // Windowed read: a transcript not appended to since the window start holds
    // no in-window snapshot, so it cannot change the rollup. One `stat` per
    // session replaces reading every sidecar on the host.
    const baseDir = registry.transcriptBaseDir ?? defaultTranscriptBaseDir()
    const since = opts.sinceMs
    // A session-scoped caller (the supervisor's cost gate, one transcript) stays
    // targeted: it must never pay for a sweep of every session on the host.
    if (opts.onlyIds) {
      const touched = await mapWithConcurrency(live, STAT_CONCURRENCY, desc =>
        touchedSince(sessionEventsPath(desc.id, baseDir), since),
      )
      live = live.filter((_, i) => touched[i])
      durable = await recentDiskDescriptors(baseDir, liveIds, since, opts.onlyIds, undefined, skip)
    } else {
      const sweep = await transcriptSweep(baseDir)
      live = await touchedLive(live, sweep, since, baseDir)
      durable = await recentDiskDescriptors(baseDir, liveIds, since, undefined, sweep, skip)
    }
  } else {
    // Disk-only rows: cached per `COLD_TTL_MS` by `coldSessionRows`, whose own
    // filter already drops `.forgotten` sidecars (a forgotten session must not
    // spend again). Same `agent-cli` rule as the registry side.
    durable = (await coldSessionRows(registry.transcriptBaseDir)).filter(
      desc => desc.kind === "agent-cli" && !liveIds.has(desc.id),
    )
  }
  let descriptors = [...live, ...durable]

  if (opts?.onlyIds) {
    const ids = opts.onlyIds
    descriptors = descriptors.filter(desc => ids.has(desc.id))
  }
  // The profile is a descriptor field, so filter before reading: a
  // profile-scoped rollup never opens another profile's transcripts.
  if (opts?.profileRef) {
    const wanted = opts.profileRef
    descriptors = descriptors.filter(desc => desc.accessProfile?.profileRef === wanted)
  }

  // Bounded fan-out: each read streams one transcript, and a daemon holds
  // thousands of them, so an unbounded Promise.all opened them all at once.
  const collected = await mapWithConcurrency(descriptors, COLLECT_SNAPSHOTS_CONCURRENCY, async desc => {
    // A per-session read failure must never sink the whole rollup: treat it
    // as "no snapshots" so a single corrupt/half-written transcript is
    // silently skipped below rather than thrown.
    const snapshots = await registry
      .readUsageSnapshots(desc.id)
      .catch(() => [])
    if (snapshots.length === 0) return undefined
    const session: SessionSnapshots = {
      sessionId: desc.id,
      profileRef: desc.accessProfile?.profileRef,
      harness: desc.harness ?? desc.adapterSlug,
      // Where the session ran — derived from the descriptor, never persisted
      // as its own field (see `deriveSessionType`).
      type: deriveSessionType(desc),
      snapshots,
    }
    return session
  })

  // Persist the freshly advanced incremental projections before returning so
  // the next daemon process starts warm instead of re-streaming every
  // unchanged transcript. Best-effort: never fails the rollup.
  await flushUsageSnapshotCache().catch(() => {})

  return collected.filter(
    (s): s is SessionSnapshots => s !== undefined,
  )
}

/**
 * Journal-backed collection: read the per-session snapshots from the local
 * usage journal and join the descriptor attribution (profile, harness,
 * session type) the journal does not carry. Sessions are keyed by id and
 * deduplicated by eventId inside the reader. A session with no descriptor
 * keeps no `profileRef`: the journal's `account` may be an access-slot name,
 * not a profile, so it is never guessed as one.
 */
async function collectJournalSessionSnapshots(
  registry: SessionsRegistry,
  opts?: { onlyIds?: Set<string>; profileRef?: string; sinceMs?: number },
): Promise<{ sessions: SessionSnapshots[]; served: Set<string> }> {
  const journalRead = await readUsageJournalSessions()
  const journal = journalRead.sessions
  const startMs = journalRead.startMs
  const served = new Set<string>()
  if (journal.size === 0) return { sessions: [], served }
  const baseDir = registry.transcriptBaseDir ?? defaultTranscriptBaseDir()
  const liveById = new Map(
    registry
      .list({ includeArchived: true })
      .filter(desc => desc.kind === "agent-cli")
      .map(desc => [desc.id, desc] as const),
  )
  // A journal can only answer on its own once two things hold: it never failed
  // to write a line in this process, and a COMPLETE import once proved it holds
  // every snapshot that existed then. Without either, every session falls back
  // to its transcript — the journal alone cannot say what it is missing.
  // A torn line (a write the process never finished) or a day file it cannot
  // read means the journal it is looking at may be missing a record, whatever
  // the marker says: that is not clean.
  const journalClean =
    usageJournalHealth().failed === 0 &&
    usageJournalCompleteThrough() !== undefined &&
    journalRead.skipped === 0 &&
    journalRead.unreadable === 0
  const sessions: SessionSnapshots[] = []
  // The sidecars of the journal's sessions the registry does not hold, resolved
  // over one bounded pool instead of one blocking read per session in the loop
  // below. `null` marks a forgotten session, which the join drops.
  const diskSidecars = await journalSidecars(journal.keys(), liveById, baseDir, opts?.onlyIds)
  for (const [sessionId, session] of journal) {
    if (opts?.onlyIds && !opts.onlyIds.has(sessionId)) continue
    if (opts?.sinceMs !== undefined && session.latestTsMs < opts.sinceMs) continue
    let desc = liveById.get(sessionId)
    if (!desc) {
      const entry = diskSidecars.get(sessionId)
      if (entry === null) continue
      if (entry) {
        const fromIndex = sessionDescriptorFromIndexEntry(entry)
        if (fromIndex.kind !== "agent-cli") continue
        desc = fromIndex
      }
    }
    const profileRef = desc ? desc.accessProfile?.profileRef : undefined
    if (opts?.profileRef && profileRef !== opts.profileRef) continue
    const harness = desc ? desc.harness ?? desc.adapterSlug : session.harness
    if (opts?.sinceMs !== undefined && journalServes(journalClean, session, startMs, desc, opts.sinceMs)) {
      served.add(sessionId)
    }
    sessions.push({
      sessionId,
      ...(profileRef !== undefined ? { profileRef } : {}),
      ...(harness !== undefined ? { harness } : {}),
      // The journal has no origin/sandbox fields yet; a session without a
      // descriptor can only be local.
      type: desc ? deriveSessionType(desc) : "local",
      snapshots: session.snapshots,
    })
  }
  return { sessions, served }
}

/**
 * The sidecars of the journal sessions the registry does not hold, resolved over
 * one bounded pool.
 *
 * The join loop needs their attribution (access profile, harness) and their
 * kind, and a journal on a real host names thousands of sessions the registry
 * dropped: read one at a time, blocking, that was seconds of event loop per
 * rollup. `null` marks a forgotten session — it must not spend again, so the
 * join drops it exactly as it did before.
 */
async function journalSidecars(
  ids: Iterable<string>,
  liveById: ReadonlyMap<string, SessionDescriptor>,
  baseDir: string,
  onlyIds?: ReadonlySet<string>,
): Promise<Map<string, SessionIndexEntry | null>> {
  const wanted = [...ids].filter(id => !liveById.has(id) && (!onlyIds || onlyIds.has(id)))
  const sidecars = new Map<string, SessionIndexEntry | null>()
  await mapWithConcurrency(wanted, SIDECAR_CONCURRENCY, async id => {
    if (await isForgottenSessionAsync(id, baseDir)) {
      sidecars.set(id, null)
      return
    }
    const entry = await readSessionIndexAsync(id, baseDir)
    if (entry) sidecars.set(id, entry)
  })
  return sidecars
}

/**
 * Can the journal answer this session's window on its own — no transcript read
 * at all? Only when its records are the exact projection of the transcript lines
 * (`session.exact`: written by the current schema version, so money round-trips
 * and every mirrored counter is projected) AND the journal provably holds the
 * session from its first snapshot. Two ways to be sure of the latter:
 *
 *  - a record STRICTLY before the window start: the reducer's baseline is the
 *    last snapshot with `ts < windowStart` and a snapshot AT the start is the
 *    first in-window one, so equality would leave it no baseline; or
 *  - the session STARTED at or after the journal's oldest record: it did not
 *    exist when the journal was already recording, so its first snapshot was
 *    mirrored like every later one.
 *
 * A session that predates the journal and has no record before the window start
 * keeps its transcript: the journal cannot say what its baseline was. So does
 * every v1 session, and every session at all while the journal reports a failed
 * write.
 */
function journalServes(
  journalClean: boolean,
  session: { exact: boolean; firstTsMs: number },
  journalStartMs: number,
  desc: SessionDescriptor | undefined,
  sinceMs: number,
): boolean {
  if (!journalClean || !session.exact) return false
  // STRICTLY before the window: the reducer's baseline is the last snapshot
  // with `ts < windowStart`, and a snapshot AT the window start counts as the
  // first in-window one. Serving a session whose journal history begins exactly
  // at the window start would hand the reducer no baseline and count its whole
  // cumulative amount as in-window spend.
  if (session.firstTsMs > 0 && session.firstTsMs < sinceMs) return true
  const startedAtMs = desc?.startedAt !== undefined ? Date.parse(desc.startedAt) : Number.NaN
  return journalStartMs > 0 && !Number.isNaN(startedAtMs) && startedAtMs >= journalStartMs
}

/** Union one session's transcript and journal snapshots, one entry per `ts`
 *  (the journal mirrors each transcript line with the same `ts`). The
 *  transcript copy wins when both carry the same instant: it is the complete
 *  record, while a journal line can predate a field being mirrored. */
function mergeSnapshotsByTimestamp(
  transcript: readonly UsageSnapshotRecord[],
  journal: readonly UsageSnapshotRecord[],
): UsageSnapshotRecord[] {
  if (journal.length === 0) return [...transcript]
  if (transcript.length === 0) return [...journal]
  const byTs = new Map<string, UsageSnapshotRecord>()
  for (const snapshot of transcript) byTs.set(snapshot.ts, snapshot)
  for (const snapshot of journal) if (!byTs.has(snapshot.ts)) byTs.set(snapshot.ts, snapshot)
  return [...byTs.values()]
}

/**
 * Usage-rollup collection over BOTH sources: the transcript history and the
 * local usage journal, merged per session and deduplicated by snapshot `ts`.
 * A session the journal has never seen still contributes its transcript; a
 * session that spans the journal's introduction keeps both its pre-journal
 * baseline (from the transcript) and any journal-only snapshot, so a window
 * never mistakes lifetime cumulative spend for an in-window delta. Both
 * sources feed the same `SessionSnapshots` shape, so the pure rollup reducer
 * cannot tell them apart.
 */
export async function collectSessionSnapshots(
  registry: SessionsRegistry,
  opts?: { onlyIds?: Set<string>; profileRef?: string; sinceMs?: number },
): Promise<SessionSnapshots[]> {
  const { sessions: journalSessions, served } = await collectJournalSessionSnapshots(registry, opts)
  const transcriptSessions = await collectTranscriptSnapshots(registry, {
    ...opts,
    ...(served.size > 0 ? { skipTranscriptFor: served } : {}),
  })
  // No early return on an empty journal: the transcript-only list is NOT in
  // session-id order (live rows first, then disk-only ones), and the reducer
  // adds money in the order it is handed. Falling through keeps one canonical
  // order whether or not the journal served anything, so the same store yields
  // the same total — bit for bit — before and after the journal fills up.
  const byId = new Map<string, SessionSnapshots>()
  for (const session of transcriptSessions) byId.set(session.sessionId, session)
  for (const session of journalSessions) {
    const fromTranscript = byId.get(session.sessionId)
    if (!fromTranscript) {
      byId.set(session.sessionId, session)
      continue
    }
    byId.set(session.sessionId, {
      ...fromTranscript,
      snapshots: mergeSnapshotsByTimestamp(fromTranscript.snapshots, session.snapshots),
    })
  }
  // Stable order, so the float sums in the reducer cannot depend on which
  // source happened to serve which session (addition is not associative: the
  // same deltas added in another order differ in the last bit). A dashboard
  // that polls therefore gets the same number every time.
  return [...byId.values()].sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
}

/** `stat` calls in flight while filtering transcripts by modification time. */
const STAT_CONCURRENCY = 64

/** Was the file modified at or after `sinceMs`? A missing file is "no". */
async function touchedSince(path: string, sinceMs: number): Promise<boolean> {
  try {
    return (await stat(path)).mtimeMs >= sinceMs
  } catch {
    return false
  }
}

/** The `agent-cli` sessions on disk, not held by the registry, whose transcript
 *  was appended to at or after `sinceMs`. Lists the base directory and stats
 *  each transcript; only the few that pass have their sidecar read (a missing
 *  or corrupt one is recovered from the transcript tail, like the full scan).
 *  `.forgotten` sessions are dropped. With `onlyIds`, only those directories
 *  are stat-ed (a session-scoped cost gate reads one transcript, not the host). */
async function recentDiskDescriptors(
  baseDir: string,
  liveIds: ReadonlySet<string>,
  sinceMs: number,
  onlyIds?: ReadonlySet<string>,
  sweep?: TranscriptSweep,
  skip?: ReadonlySet<string>,
): Promise<SessionDescriptor[]> {
  let names: string[]
  if (sweep) {
    names = sweep.names
  } else {
    try {
      names = (await readdir(baseDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
    } catch {
      return []
    }
  }
  const candidates = names.filter(
    id => !liveIds.has(id) && (!onlyIds || onlyIds.has(id)) && !skip?.has(id),
  )
  if (sweep) {
    return recentFromSweep(candidates, sinceMs, sweep, baseDir)
  }
  const recent = await mapWithConcurrency(candidates, STAT_CONCURRENCY, id =>
    touchedSince(sessionEventsPath(id, baseDir), sinceMs),
  )
  return diskDescriptors(candidates.filter((_, i) => recent[i]), baseDir)
}

/** The last step of the `stat` version above, over mtimes the sweep already
 *  collected: only sessions touched in the window get their sidecar read. */
async function recentFromSweep(
  candidates: readonly string[],
  sinceMs: number,
  sweep: TranscriptSweep,
  baseDir: string,
): Promise<SessionDescriptor[]> {
  const picked = candidates.filter(id => touchedIn(sweep, id, sinceMs))
  return diskDescriptors(picked, baseDir, sweep.descriptors)
}

/** Sidecar reads in flight while resolving a window's disk-only rows. These are
 *  small JSON files, so the read is latency, not bandwidth: a pool is what
 *  turns a per-session await, in order, into a single pass. */
const SIDECAR_CONCURRENCY = 32

/**
 * The `agent-cli` descriptors of `ids`, read from their sidecars over a bounded
 * pool.
 *
 * `memo` is the sweep's own map, so a second windowed call inside
 * `COLD_TTL_MS` resolves no sidecar at all: the same `COLD_TTL_MS` budget the
 * sweep already applies to the mtimes (and `coldSessionRows` applies to the
 * whole disk half) covers the descriptors read from them. A session's sidecar
 * changing inside that window — a profile switch, a title edit — is picked up
 * by the next sweep, and so is a `.forgotten` marker, which is cached as the
 * absent verdict it is.
 */
async function diskDescriptors(
  ids: readonly string[],
  baseDir: string,
  memo?: Map<string, SessionDescriptor | null>,
): Promise<SessionDescriptor[]> {
  const resolved = await mapWithConcurrency(ids, SIDECAR_CONCURRENCY, id =>
    resolveDiskDescriptor(id, baseDir, memo),
  )
  return resolved.filter((desc): desc is SessionDescriptor => desc !== undefined)
}

async function resolveDiskDescriptor(
  id: string,
  baseDir: string,
  memo?: Map<string, SessionDescriptor | null>,
): Promise<SessionDescriptor | undefined> {
  const cached = memo?.get(id)
  if (cached !== undefined) return cached ?? undefined
  const desc = await readDiskDescriptor(id, baseDir)
  memo?.set(id, desc ?? null)
  return desc
}

/** One disk-only row: a forgotten session is out, a sidecar that is missing or
 *  unreadable falls back to the transcript tail, and only `agent-cli` sessions
 *  carry usage snapshots. */
async function readDiskDescriptor(id: string, baseDir: string): Promise<SessionDescriptor | undefined> {
  if (await isForgottenSessionAsync(id, baseDir)) return undefined
  const entry = (await readSessionIndexAsync(id, baseDir)) ?? deriveIndexFromTranscript(id, baseDir)
  if (!entry) return undefined
  const desc = sessionDescriptorFromIndexEntry(entry)
  return desc.kind === "agent-cli" ? desc : undefined
}

/** One store-wide `readdir` plus one `stat` per session directory, kept for
 *  {@link COLD_TTL_MS}. */
interface TranscriptSweep {
  baseDir: string
  at: number
  /** Session directory names, as listed. */
  names: string[]
  /** `events.jsonl` mtime (epoch ms) per session id; a session with no
   *  transcript has no entry. */
  mtimes: Map<string, number>
  /** Disk-only descriptors resolved from the sidecars of an already-swept
   *  session, `null` for one that resolves to nothing (forgotten, unreadable,
   *  not `agent-cli`). Kept for the life of the sweep, so a second windowed call
   *  inside `COLD_TTL_MS` reads no sidecar. */
  descriptors: Map<string, SessionDescriptor | null>
}

let sweepCache: TranscriptSweep | undefined

/** Drop the swept mtimes — tests, and a caller that just rewrote the store. */
export function resetTranscriptSweepCache(): void {
  sweepCache = undefined
}

/**
 * The modification time of every session's transcript on this store, reused
 * for `COLD_TTL_MS`.
 *
 * A windowed rollup only needs one thing from the filesystem: which sessions
 * were appended to since the window start. Answering that costs a `readdir` of
 * the base directory plus a `stat` per session directory — on a store with six
 * figures of sessions, the dominant cost of the call, and a dashboard polls the
 * rollup far more often than a transcript is appended to (a session writes one
 * snapshot per turn, not per second). Same staleness budget as
 * `coldSessionRows`, which already decides the disk-only half on a 30 s window:
 * a transcript appended to inside that window is picked up by the next sweep.
 */
async function transcriptSweep(baseDir: string): Promise<TranscriptSweep> {
  const now = Date.now()
  if (sweepCache && sweepCache.baseDir === baseDir && now - sweepCache.at < COLD_TTL_MS) return sweepCache
  let names: string[]
  try {
    names = (await readdir(baseDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
  } catch {
    names = []
  }
  const mtimes = new Map<string, number>()
  await mapWithConcurrency(names, STAT_CONCURRENCY, async id => {
    try {
      mtimes.set(id, (await stat(sessionEventsPath(id, baseDir))).mtimeMs)
    } catch {
      // No transcript for this directory: it cannot contribute a snapshot.
    }
  })
  sweepCache = { baseDir, at: now, names, mtimes, descriptors: new Map() }
  return sweepCache
}

/** Was the session's transcript swept as modified at or after `sinceMs`? A
 *  session the sweep did not see (no transcript yet) is "no". */
function touchedIn(sweep: TranscriptSweep, id: string, sinceMs: number): boolean {
  const mtimeMs = sweep.mtimes.get(id)
  return mtimeMs !== undefined && mtimeMs >= sinceMs
}

/**
 * The registry's live sessions that the sweep says were appended to inside the
 * window — plus the ones the sweep has never seen, which are `stat`-ed
 * directly.
 *
 * That fallback is what keeps a session started AFTER the sweep visible: the
 * sweep holds no mtime for it (no directory then, or no transcript yet), so the
 * cached verdicts say nothing about it and the dashboard must not lose it for
 * `COLD_TTL_MS`. The targeted `stat`s are bounded by the registry, not by the
 * store.
 */
async function touchedLive(
  live: readonly SessionDescriptor[],
  sweep: TranscriptSweep,
  sinceMs: number,
  baseDir: string,
): Promise<SessionDescriptor[]> {
  const out: SessionDescriptor[] = []
  const unknown: SessionDescriptor[] = []
  for (const desc of live) {
    if (sweep.mtimes.has(desc.id)) {
      if (touchedIn(sweep, desc.id, sinceMs)) out.push(desc)
    } else {
      unknown.push(desc)
    }
  }
  const appeared = await mapWithConcurrency(unknown, STAT_CONCURRENCY, desc =>
    touchedSince(sessionEventsPath(desc.id, baseDir), sinceMs),
  )
  unknown.forEach((desc, i) => {
    if (appeared[i]) out.push(desc)
  })
  return out
}

/** Transcripts `collectTranscriptSnapshots` reads at the same time. */
export const COLLECT_SNAPSHOTS_CONCURRENCY = 8

/** `Promise.all(items.map(fn))` with at most `limit` calls in flight; results
 *  keep the input order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/** Overall wall-clock cap on the whole enrichment fan-out — a floor over the
 *  reader's own per-call timeout so one wedged provider can't stall the
 *  rollup. Well beyond a single ~2500ms reader probe, but still short. */
const DEFAULT_ENRICH_CAP_MS = 5_000

/**
 * Best-effort enrich a rollup's `byProfile` entries with each profile's live
 * provider remaining quota. Pure over its inputs (returns a NEW rollup, never
 * mutates), and non-fatal by construction:
 *
 *  - `"unknown"`/empty profileRefs are skipped (no real profile to query).
 *  - an unresolvable profile is skipped.
 *  - each `reader.readRemainingQuota` runs under `Promise.allSettled`, so one
 *    rejection attaches no `remaining` and leaves every other entry intact.
 *  - the whole fan-out is capped by `timeoutMs`; if the cap fires first the
 *    ORIGINAL (un-enriched) rollup is returned.
 */
export async function enrichWithRemainingQuota(
  rollup: UsageRollup,
  opts: {
    reader: RemainingQuotaReader
    resolveProfile: (profileRef: string) => QuotaReadableProfile | undefined
    window: string
    timeoutMs?: number
  },
): Promise<UsageRollup> {
  const targets = rollup.byProfile
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.profileRef !== "unknown" && entry.profileRef.length > 0)

  if (targets.length === 0) return rollup

  const work = Promise.allSettled(
    targets.map(async ({ entry, index }) => {
      const profile = opts.resolveProfile(entry.profileRef)
      const remaining = profile
        ? await opts.reader.readRemainingQuota(profile, opts.window)
        : undefined
      return { index, remaining }
    }),
  )

  const capMs = opts.timeoutMs ?? DEFAULT_ENRICH_CAP_MS
  const cap = new Promise<null>(resolve => {
    setTimeout(() => resolve(null), capMs)
  })
  const settled = await Promise.race([work, cap])
  if (settled === null) return rollup // overall cap fired → leave rollup as-is

  const remainingByIndex = new Map<number, RemainingQuota>()
  for (const result of settled) {
    if (result.status === "fulfilled" && result.value.remaining) {
      remainingByIndex.set(result.value.index, result.value.remaining)
    }
  }
  if (remainingByIndex.size === 0) return rollup

  return {
    ...rollup,
    byProfile: rollup.byProfile.map((entry, index) => {
      const remaining = remainingByIndex.get(index)
      return remaining ? { ...entry, remaining } : entry
    }),
  }
}

/** Project a stored `AuthProfile` down to the minimal shape a quota reader
 *  needs. */
export function toQuotaReadableProfile(profile: AuthProfile): QuotaReadableProfile {
  return {
    profileRef: profile.id,
    endpoint: profile.endpoint,
    method: profile.method,
    ...(profile.source ? { source: profile.source } : {}),
  }
}

/**
 * Surface-shared, fully non-fatal wrapper both the `usage_rollup` MCP tool and
 * `GET /usage/rollup` call after `rollupUsage`. Instantiates the Anthropic
 * reader (side-effect-free unless `deps.probe` opts into a live refresh),
 * resolves the auth profiles once, and enriches — but if ANYTHING throws
 * (profile load, reader construction, enrichment) it returns the original
 * rollup untouched. The rollup NEVER depends on this succeeding.
 *
 * `deps` is injectable purely for tests; production passes nothing.
 */
export async function enrichRollupWithProviderQuota(
  rollup: UsageRollup,
  window: string,
  deps?: {
    reader?: RemainingQuotaReader
    loadProfiles?: () => Promise<AuthProfile[]>
    timeoutMs?: number
    /** Opt in to a live provider refresh. Default false = side-effect-free
     *  (last-seen store values only); the reporting read never makes a
     *  provider call unless the caller explicitly asked. */
    probe?: boolean
  },
): Promise<UsageRollup> {
  try {
    const reader =
      deps?.reader ?? new AnthropicRemainingQuotaReader({ liveProbe: deps?.probe ?? false })
    const profiles = await (deps?.loadProfiles ?? (() => listAuthProfiles()))()
    const byId = new Map(profiles.map(p => [p.id, p]))
    return await enrichWithRemainingQuota(rollup, {
      reader,
      resolveProfile: ref => {
        const profile = byId.get(ref)
        return profile ? toQuotaReadableProfile(profile) : undefined
      },
      window,
      ...(deps?.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    })
  } catch {
    return rollup
  }
}

/** Project a stored `AuthProfile` down to the minimal shape a credits reader
 *  needs. */
function toCreditReadableProfile(profile: AuthProfile): CreditReadableProfile {
  return {
    profileRef: profile.id,
    endpoint: profile.endpoint,
    method: profile.method,
    ...(profile.credentialRef ? { credentialRef: profile.credentialRef } : {}),
  }
}

/**
 * Best-effort enrich a rollup's `byProfile` entries with each profile's live
 * provider account credits (prepaid USD balance). Structurally identical to
 * {@link enrichWithRemainingQuota}: pure over its inputs (returns a NEW rollup,
 * never mutates), and non-fatal by construction:
 *
 *  - `"unknown"`/empty profileRefs are skipped (no real profile to query).
 *  - an unresolvable profile is skipped.
 *  - each `reader.readAccountCredits` runs under `Promise.allSettled`, so one
 *    rejection attaches no `credits` and leaves every other entry intact.
 *  - the whole fan-out is capped by `timeoutMs`; if the cap fires first the
 *    ORIGINAL (un-enriched) rollup is returned.
 *  - `credits` is attached only where defined; otherwise the entry is left
 *    untouched (omitted, never null).
 */
export async function enrichWithAccountCredits(
  rollup: UsageRollup,
  opts: {
    reader: AccountCreditsReader
    resolveProfile: (profileRef: string) => CreditReadableProfile | undefined
    ctx: CreditReadCtx
    timeoutMs?: number
  },
): Promise<UsageRollup> {
  const targets = rollup.byProfile
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.profileRef !== "unknown" && entry.profileRef.length > 0)

  if (targets.length === 0) return rollup

  const work = Promise.allSettled(
    targets.map(async ({ entry, index }) => {
      const profile = opts.resolveProfile(entry.profileRef)
      const credits = profile
        ? await opts.reader.readAccountCredits(profile, opts.ctx)
        : undefined
      return { index, credits }
    }),
  )

  const capMs = opts.timeoutMs ?? DEFAULT_ENRICH_CAP_MS
  const cap = new Promise<null>(resolve => {
    setTimeout(() => resolve(null), capMs)
  })
  const settled = await Promise.race([work, cap])
  if (settled === null) return rollup // overall cap fired → leave rollup as-is

  const creditsByIndex = new Map<number, AccountCredits>()
  for (const result of settled) {
    if (result.status === "fulfilled" && result.value.credits) {
      creditsByIndex.set(result.value.index, result.value.credits)
    }
  }
  if (creditsByIndex.size === 0) return rollup

  return {
    ...rollup,
    byProfile: rollup.byProfile.map((entry, index) => {
      const credits = creditsByIndex.get(index)
      return credits ? { ...entry, credits } : entry
    }),
  }
}

/**
 * Surface-shared, fully non-fatal wrapper both the `usage_rollup` MCP tool and
 * `GET /usage/rollup` call after `enrichRollupWithProviderQuota`. Instantiates
 * the provider credits reader, builds a default read context (resolving a
 * profile's `credentialRef` through the keychain, real `fetch`), resolves the
 * auth profiles once, and enriches — but if ANYTHING throws (profile load,
 * reader construction, enrichment) it returns the input rollup untouched.
 *
 * Default is SAFE: a balance GET fires only for an `openrouter`/`moonshot`
 * api-key profile with a resolvable `credentialRef`. With none present, nothing
 * is fetched and the rollup is byte-identical. `deps` is injectable purely for
 * tests; production passes nothing.
 *
 * This is also where the usage JOURNAL's health rides: both surfaces call this
 * last, so attaching `journalHealth` here means a failing journal is visible
 * from the same output as spend without a second hook in each surface (the
 * REST route lives in a file at its line cap). It is a copy of process counters,
 * free to read — the rollup is otherwise unchanged.
 */
export async function enrichRollupWithAccountCredits(
  rollup: UsageRollup,
  deps?: {
    reader?: AccountCreditsReader
    loadProfiles?: () => Promise<AuthProfile[]>
    ctx?: CreditReadCtx
    timeoutMs?: number
  },
): Promise<UsageRollup> {
  try {
    const reader = deps?.reader ?? new ProviderAccountCreditsReader()
    const ctx: CreditReadCtx =
      deps?.ctx ?? {
        resolveCredential: async ref => {
          const stored = await new KeychainStore().read(profileSlot(ref)).catch(() => undefined)
          return stored?.value
        },
        fetchImpl: fetch,
      }
    const profiles = await (deps?.loadProfiles ?? (() => listAuthProfiles()))()
    const byId = new Map(profiles.map(p => [p.id, p]))
    const enriched = await enrichWithAccountCredits(rollup, {
      reader,
      resolveProfile: ref => {
        const profile = byId.get(ref)
        return profile ? toCreditReadableProfile(profile) : undefined
      },
      ctx,
      ...(deps?.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    })
    return withJournalHealth(enriched)
  } catch {
    // A failed balance read must not take the journal's health down with it.
    return withJournalHealth(rollup)
  }
}

/**
 * Attach the journal's counters ONLY when it has failed something. A healthy
 * journal leaves the rollup untouched, which is what lets this wrapper keep its
 * "byte-identical when there is nothing to enrich" contract — the alarm appears
 * exactly when a line was actually lost.
 */
function withJournalHealth(rollup: UsageRollup): UsageRollup {
  const health = usageJournalHealth()
  return health.failed > 0 ? { ...rollup, journalHealth: health } : rollup
}
