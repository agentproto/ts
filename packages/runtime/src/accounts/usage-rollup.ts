/**
 * PURE, provider-agnostic spend rollup over durable `usage_snapshot`
 * transcript records — "how much did profile X / model Y / harness Z spend in
 * the last 5h / 7d?".
 *
 * This module is intentionally pure: no fs, no `Date.now`, no side effects. It
 * takes an injected clock (`opts.nowMs`) and hand-collected snapshots so the
 * whole reduction is unit-testable without touching disk. The surface layer
 * (MCP tool / REST route / CLI, built on top of these exports) is responsible
 * for reading snapshots off disk and stamping the wall clock.
 *
 * Four correctness pins this module MUST uphold — the tests would fail if any
 * were violated:
 *
 *  1. CUMULATIVE, not deltas. Every `usage_snapshot` carries the descriptor's
 *     CUMULATIVE `costUsd`/`tokensIn`/`tokensOut` (see `buildUsageSnapshot` in
 *     sessions.ts), written every turn-end AND at exit. Summing snapshots would
 *     double-count. A session's window value per field is
 *     `latest-in-window − last-snapshot-at-or-before-window-start` (baseline 0
 *     when the session's first snapshot is itself inside the window).
 *
 *  2. `no-pricing` / `none` snapshots contribute ZERO dollars. Their tokens go
 *     into a separate `unpricedTokens` bucket — never a fabricated 0-cost, and
 *     never re-priced here. Snapshots were already priced authoritatively at
 *     write-time (`deriveSessionUsage`); this module SUMS pre-computed `costUsd`
 *     deltas and never re-prices. Re-pricing would invent dollars for an
 *     unpriced model.
 *
 *  3. Windows are ROLLING: `[now − duration, now]`.
 *
 *  4. The rollup is a priced ESTIMATE, tagged `basis: "local-estimate"`.
 */

// Type-only imports keep this module free of side effects, and so does the one
// value import below. `remaining`/`credits` on a `byProfile` entry are set exclusively by
// the impure enrichment surface layer, never by `rollupUsage` here. The one
// value import is the rate math: it lives beside the descriptor projection so
// a window and a session divide tokens by wall time the same way.
import type { RemainingQuota } from "./remaining-quota.js"
import type { AccountCredits } from "./credits.js"
import type { UsageJournalHealth } from "./usage-journal.js"
import { speedFromCounters, type SessionSpeed, type SpeedCounters } from "./usage.js"

/** A single durable `usage_snapshot` record, projected to the fields the
 *  rollup needs. `source` decides priced vs unpriced (see pin 2). Cost/token
 *  fields are optional because the writer omits absent ones so a missing value
 *  never reads as a measured 0. */
export type UsageSnapshotRecord = {
  ts: string
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  /** Prompt-cache read / cache-creation / reasoning tokens, as the writer
   *  recorded them. Cumulative like the other counters (pin 1). Optional:
   *  a source that doesn't report the split leaves the field out, so a
   *  missing value never reads as a measured 0. */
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
  /** Completed turns, tool calls and turn wall time, cumulative like the
   *  token counters and omitted when the source doesn't report them. */
  turns?: number
  toolCalls?: number
  durationMs?: number
  /** Context window size and the latest occupancy, as recorded at snapshot
   *  time. `contextUsed` is omitted when it failed validation at write time. */
  contextSize?: number
  contextUsed?: number
  model?: string
  /** Billing classification recorded with the snapshot, when known. `batch`
   *  marks a batch job's own usage line (`appendBatchUsageJournal`): there is
   *  no session behind it, so it is never `subscription`/`api-key`. */
  billing?: "subscription" | "api-key" | "free" | "unknown" | "batch"
  /** What the account actually paid under `billing` (0 for flat-rate/free). */
  paidCostUsd?: number
  /** `batch` marks a batch job's own usage line: it carries the cost the
   *  provider charged at the batch tariff, so it counts as priced (pin 2). */
  source: "adapter" | "computed" | "no-pricing" | "none" | "batch"
}

// The classifier itself lives in one leaf module shared with the Langfuse
// tracer (`sessions/session-type.js`), so the rollup and the tracer can never
// label the same descriptor differently. Re-exported here to keep this
// module's public surface unchanged.
import type { SessionType } from "../sessions/session-type.js"
export { deriveSessionType } from "../sessions/session-type.js"
export type { SessionType, SessionTypeSignals } from "../sessions/session-type.js"

/** All snapshots for one session plus the attribution keys the caller resolved
 *  off the session descriptor (`desc.accessProfile?.profileRef`,
 *  `desc.harness ?? desc.adapterSlug`, `desc.origin` / sandbox fields). */
export interface SessionSnapshots {
  sessionId: string
  profileRef?: string
  harness?: string
  /** Derived from descriptor fields via {@link deriveSessionType}; defaults
   *  to `local` when omitted. */
  type?: SessionType
  snapshots: UsageSnapshotRecord[]
}

/** A summed spend bucket. `spentUsd` counts only priced snapshots; unpriced
 *  token deltas land in `unpricedTokens` (pin 2).
 *
 *  The cache-split fields are OPTIONAL and absent-stays-absent: they carry the
 *  window's summed prompt-cache read / cache-creation / reasoning tokens and
 *  are omitted entirely when no contributing session reported them — a window
 *  of adapters that expose no cache split never reads as a measured 0. They
 *  are filled for priced sessions only (an unpriced session's tokens land in
 *  `unpricedTokens`, never in a priced bucket). */
export interface UsageBucket {
  spentUsd: number
  tokensIn: number
  tokensOut: number
  unpricedTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** A bucket plus the window's measured throughput. `speed` is absent when none
 *  of the bucket's sessions reported timing counters — a bucket of untimed
 *  sessions has no rate, and must not read as 0 tokens/s. */
export type UsageBucketEntry = UsageBucket & { speed?: SessionSpeed }

/**
 * The timing counters a window sums before dividing: cumulative like the token
 * counters, so a bucket's rate is the sum of its sessions' tokens over the sum
 * of their wall time — never an average of their rates.
 *
 * `visibleTokens` is each contributing session's OWN visible-output count, so a
 * bucket mixing harnesses that disagree on whether reasoning sits inside the
 * output count still has an exact coverage denominator. It is the one key that
 * can be UNKNOWN rather than zero: a session that cannot say how much of its
 * output was visible leaves the bucket's coverage unmeasured instead of
 * shrinking the denominator.
 */
interface SpeedSums {
  genWallTokens: number
  genWallMs: number
  textWallTokens: number
  textWallMs: number
  reasoningWallTokens: number
  reasoningWallMs: number
  /** Summed visible-output count, or undefined when a contributing session
   *  could not say how much of its output was visible (see
   *  {@link visibleTokensOf}) — one such session makes the group's denominator
   *  unknown, since summing only the sessions that can would inflate every
   *  coverage in the group. */
  visibleTokens?: number
  reasoningTokens: number
}

const SPEED_SUM_KEYS = [
  "genWallTokens",
  "genWallMs",
  "textWallTokens",
  "textWallMs",
  "reasoningWallTokens",
  "reasoningWallMs",
  "reasoningTokens",
] as const satisfies readonly (keyof SpeedSums)[]

/** Add one session's window counters to a group's. */
function addSpeedSums(target: SpeedSums, add: SpeedSums): void {
  for (const k of SPEED_SUM_KEYS) target[k] += add[k]
  // Visible-output count: unknown in a member makes the group's unknown, for
  // the same reason the baseline is taken per record rather than assumed.
  target.visibleTokens =
    target.visibleTokens === undefined || add.visibleTokens === undefined
      ? undefined
      : target.visibleTokens + add.visibleTokens
}

/** Add to the sums kept under `key`, creating them on first sight. */
function addSpeedSumsFor(groups: Map<string, SpeedSums>, key: string, sums: SpeedSums): void {
  const held = groups.get(key)
  if (held === undefined) {
    groups.set(key, { ...sums })
    return
  }
  addSpeedSums(held, sums)
}

export interface UsageRollup {
  window: string
  windowMs: number
  basis: "local-estimate"
  now: string
  windowStart: string
  total: UsageBucketEntry
  /** Per-profile spend. The optional `remaining`/`credits` are populated ONLY
   *  by the best-effort enrichment surface layer
   *  (`enrichWithRemainingQuota` / `enrichWithAccountCredits`) — the pure
   *  `rollupUsage` below never sets either. */
  byProfile: Array<
    { profileRef: string } & UsageBucketEntry & {
        remaining?: RemainingQuota
        credits?: AccountCredits
      }
  >
  byModel: Array<{ model: string } & UsageBucketEntry>
  byHarness: Array<{ harness: string } & UsageBucketEntry>
  byType: Array<{ type: SessionType } & UsageBucketEntry>
  /** Per-UTC-calendar-day spend, present ONLY when `rollupUsage` was called
   *  with `byDay: true`. Sparse (days with no snapshot are absent) and sorted
   *  by `day` ascending. `day` is `YYYY-MM-DD` in UTC. */
  byDay?: Array<{ day: string } & UsageBucketEntry>
  sessionsConsidered: number
  /** How the usage JOURNAL is doing, attached by the impure surface layer —
   *  the pure `rollupUsage` never sets it, and a healthy journal is not
   *  attached at all, so its absence means "nothing was lost". Present only
   *  when at least one append failed: a failing journal has to be visible from
   *  the surface that reports spend, not just in a log line. */
  journalHealth?: UsageJournalHealth
}

const MS_S = 1_000
const MS_M = 60_000
const MS_H = 3_600_000
const MS_D = 86_400_000
const MS_W = 604_800_000

/** Milliseconds for a single shorthand unit char. `undefined` for an unknown
 *  char — the regexes only ever pass `s|m|h|d|w`, but this keeps the lookup
 *  total under `noUncheckedIndexedAccess`. */
function unitMs(unit: string): number | undefined {
  switch (unit) {
    case "s":
      return MS_S
    case "m":
      return MS_M
    case "h":
      return MS_H
    case "d":
      return MS_D
    case "w":
      return MS_W
    default:
      return undefined
  }
}

/**
 * Parse a rolling-window spec into milliseconds.
 *
 * Accepts two forms:
 *  - shorthand `<int><s|m|h|d|w>` — e.g. "5h", "7d", "30m", "2w"
 *  - ISO-8601 durations — e.g. "P7D", "PT5H", "P1DT12H", "PT30M"
 *
 * Returns `{ error }` for anything unparseable or non-positive. Deliberately
 * NOT reused from the CLI's `util/duration.ts` — that one is ms-based, has no
 * days/weeks, and rejects the bare-shorthand semantics we need here.
 */
export function parseWindow(w: string): { ms: number } | { error: string } {
  const raw = typeof w === "string" ? w.trim() : ""
  if (!raw) return { error: "empty window" }

  // Shorthand: <int><unit>, unit ∈ s|m|h|d|w
  const short = /^(\d+)([smhdw])$/.exec(raw)
  if (short) {
    const value = Number(short[1])
    const per = unitMs(short[2] ?? "")
    if (per === undefined) return { error: `unparseable window: ${w}` }
    const ms = value * per
    if (!(ms > 0)) return { error: `non-positive window: ${w}` }
    return { ms }
  }

  // ISO-8601 duration. Only the day/time components are meaningful for a
  // rolling spend window — years and months are calendar-relative and
  // deliberately unsupported (a "spend in the last month" would be ambiguous).
  const iso = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(raw)
  if (iso) {
    const [, wk, d, h, m, s] = iso
    // A bare "P" or "PT" (all groups absent) is not a valid duration.
    if (!wk && !d && !h && !m && !s) return { error: `unparseable window: ${w}` }
    const ms =
      (wk ? Number(wk) * MS_W : 0) +
      (d ? Number(d) * MS_D : 0) +
      (h ? Number(h) * MS_H : 0) +
      (m ? Number(m) * MS_M : 0) +
      (s ? Number(s) * MS_S : 0)
    if (!(ms > 0)) return { error: `non-positive window: ${w}` }
    return { ms }
  }

  return { error: `unparseable window: ${w}` }
}

/** `0` for a non-number, else the number itself — a missing cumulative field
 *  reads as "unmeasured, treat as 0" for delta math. */
function num(x: number | undefined): number {
  return typeof x === "number" ? x : 0
}

function emptyBucket(): UsageBucket {
  return { spentUsd: 0, tokensIn: 0, tokensOut: 0, unpricedTokens: 0 }
}

/** The optional cache-split fields of a bucket, in response order. The same
 *  keys exist on {@link UsageSnapshotRecord} (the rollup's input shape), so
 *  one list drives both the delta math and the bucket merge. */
const CACHE_KEYS = [
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const satisfies readonly (keyof UsageBucket & keyof UsageSnapshotRecord)[]

function addInto(target: UsageBucket, b: UsageBucket): void {
  target.spentUsd += b.spentUsd
  target.tokensIn += b.tokensIn
  target.tokensOut += b.tokensOut
  target.unpricedTokens += b.unpricedTokens
  // Absent stays absent: a bucket that never saw a reported cache split
  // keeps the field missing rather than reading as a measured 0.
  for (const k of CACHE_KEYS) {
    const v = b[k]
    if (v === undefined) continue
    target[k] = (target[k] ?? 0) + v
  }
}

/** Group buckets by a key, sum each group, then sort `spentUsd` desc, key asc,
 *  for deterministic output. */
function groupBy<K extends string>(
  entries: Array<{ key: string; bucket: UsageBucket }>,
  keyField: K,
): Array<Record<K, string> & UsageBucket> {
  const groups = new Map<string, UsageBucket>()
  for (const { key, bucket } of entries) {
    let acc = groups.get(key)
    if (!acc) {
      acc = emptyBucket()
      groups.set(key, acc)
    }
    addInto(acc, bucket)
  }
  return Array.from(groups.entries())
    .map(([key, bucket]) => ({ [keyField]: key, ...bucket }) as Record<K, string> & UsageBucket)
    .sort((a, b) => b.spentUsd - a.spentUsd || (a[keyField] < b[keyField] ? -1 : a[keyField] > b[keyField] ? 1 : 0))
}

/** Window value of one snapshot against a baseline snapshot (pins 1 and 2):
 *  `latest − baseline` per field, priced vs unpriced decided by `latest`. */
function windowBucket(latest: UsageSnapshotRecord, baseline: UsageSnapshotRecord | undefined): UsageBucket {
  // Clamp negative deltas to 0: cumulative fields should be monotonic; a
  // non-monotonic anomaly must never subtract from the total.
  const costDelta = Math.max(0, num(latest.costUsd) - num(baseline?.costUsd))
  const tokInDelta = Math.max(0, num(latest.tokensIn) - num(baseline?.tokensIn))
  const tokOutDelta = Math.max(0, num(latest.tokensOut) - num(baseline?.tokensOut))

  // Priced vs unpriced is decided by whether the LATEST snapshot carries a
  // real cost number (adapter/computed) — never re-priced here (pin 2).
  const bucket = emptyBucket()
  if (typeof latest.costUsd === "number") {
    bucket.spentUsd = costDelta
    bucket.tokensIn = tokInDelta
    bucket.tokensOut = tokOutDelta
    // Cache split: cumulative like the other counters (pin 1). A snapshot
    // that doesn't report the field contributes nothing for it — the field
    // stays absent rather than reading as a measured 0.
    for (const k of CACHE_KEYS) {
      const latestValue = latest[k]
      if (latestValue === undefined) continue
      bucket[k] = Math.max(0, latestValue - num(baseline?.[k]))
    }
  } else {
    // Unpriced: 0 dollars, tokens accumulate in the separate bucket.
    bucket.unpricedTokens = tokInDelta + tokOutDelta
  }
  return bucket
}

/** `YYYY-MM-DD` of a timestamp in UTC. */
function utcDay(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10)
}

/** The counters a rate divides, in the shape the rate math takes. `textTokens`
 *  is the group's summed visible-output count (see {@link SpeedSums}). */
function asSpeedCounters(sums: SpeedSums): SpeedCounters {
  return {
    genWallTokens: sums.genWallTokens,
    genWallMs: sums.genWallMs,
    textWallTokens: sums.textWallTokens,
    textWallMs: sums.textWallMs,
    reasoningWallTokens: sums.reasoningWallTokens,
    reasoningWallMs: sums.reasoningWallMs,
    ...(sums.visibleTokens !== undefined ? { textTokens: sums.visibleTokens } : {}),
    reasoningTokens: sums.reasoningTokens,
  }
}

/** The {@link SpeedSums} counters a snapshot records directly (everything but
 *  the derived visible-output count). */
type SpeedCounterKey =
  | "genWallTokens"
  | "genWallMs"
  | "textWallTokens"
  | "textWallMs"
  | "reasoningWallTokens"
  | "reasoningWallMs"
  | "reasoningTokens"

/**
 * A snapshot's cumulative visible-output count: the `textTokens` the writer
 * recorded when it did, otherwise the same count derived from that snapshot's
 * own counters and inclusion flag — using the writer's own validity rule (see
 * `projectOutputComposition`), so a split this function accepts is one the
 * writer would have accepted too.
 *
 * Per RECORD, never per delta: a session whose pre-window baseline was written
 * before `textTokens` existed still has a countable baseline, so the window
 * gets its own visible tokens instead of the session's lifetime total.
 *
 * `undefined` — not 0 — when this record cannot say how much of its output was
 * visible: it carried neither the written count nor a declared split, or it
 * declared one that claims more reasoning than output. A 0 here would be read
 * as "this baseline had no visible tokens" and divide the window by the
 * session's lifetime count instead of staying unmeasured.
 */
function visibleTokensOf(record: UsageSnapshotRecord | undefined): number | undefined {
  if (record === undefined) return undefined
  if (record.textTokens !== undefined) return num(record.textTokens)
  // Both derived branches need the output count they derive from: the writer
  // only records `textTokens` when `tokensOut` is present (see
  // `projectOutputComposition`), so a record that declares a split without it
  // is unmeasured there and must be unmeasured here — `num(undefined)` would
  // hand back 0 and turn that baseline into the lifetime denominator again.
  const tokensOut = record.tokensOut
  if (tokensOut === undefined) return undefined
  if (record.outputIncludesReasoning === false) return tokensOut
  if (record.outputIncludesReasoning === true && record.reasoningTokens !== undefined) {
    // Same rule as the writer: a split that claims more reasoning than output
    // is not a split, it is an unmeasured record.
    if (record.reasoningTokens > tokensOut) return undefined
    return tokensOut - record.reasoningTokens
  }
  return undefined
}

/**
 * A bucket's window timing counters, or undefined when its session reports
 * none. Same cumulative arithmetic as {@link windowBucket}: latest minus the
 * last snapshot before the window, negatives clamped to 0 — including the
 * visible-output count, taken per record by {@link visibleTokensOf} so a
 * baseline written before `textTokens` existed still subtracts.
 */
function windowSpeedSums(
  latest: UsageSnapshotRecord,
  baseline: UsageSnapshotRecord | undefined,
): SpeedSums | undefined {
  const delta = (k: SpeedCounterKey): number =>
    Math.max(0, num(latest[k]) - num(baseline?.[k]))
  // No baseline at all means the session's first snapshot is inside the
  // window, so its count starts at 0; a baseline that exists but cannot say
  // keeps the window's count unknown.
  const latestVisible = visibleTokensOf(latest)
  const baselineVisible = baseline === undefined ? 0 : visibleTokensOf(baseline)
  const sums: SpeedSums = {
    genWallTokens: delta("genWallTokens"),
    genWallMs: delta("genWallMs"),
    textWallTokens: delta("textWallTokens"),
    textWallMs: delta("textWallMs"),
    reasoningWallTokens: delta("reasoningWallTokens"),
    reasoningWallMs: delta("reasoningWallMs"),
    visibleTokens:
      latestVisible === undefined || baselineVisible === undefined
        ? undefined
        : Math.max(0, latestVisible - baselineVisible),
    reasoningTokens: delta("reasoningTokens"),
  }
  // Nothing was timed in this window: no rate to contribute (and no zero to
  // average in).
  if (sums.genWallMs === 0 && sums.textWallMs === 0 && sums.reasoningWallMs === 0) {
    return undefined
  }
  return sums
}

/** A grouped bucket with its throughput block attached, when it has one. */
function withSpeed<T extends UsageBucket>(
  entry: T,
  sums: SpeedSums | undefined,
): T & { speed?: SessionSpeed } {
  if (sums === undefined) return entry
  const speed = speedFromCounters(asSpeedCounters(sums))
  return speed !== undefined ? { ...entry, speed } : entry
}

/**
 * Roll up per-session cumulative snapshots into a windowed spend estimate.
 *
 * `sessionsConsidered` counts only sessions that contributed at least one
 * in-window snapshot — a session whose snapshots all fall outside the window
 * is skipped entirely and does NOT count. (A session present only as a
 * pre-window baseline contributes no delta and no bucket, so counting it would
 * overstate "how many sessions spent in this window".)
 *
 * Throws on a `parseWindow` error: the surface layer validates the window
 * before calling, but a clear throw guards a direct/misuse call.
 */
export function rollupUsage(
  sessions: SessionSnapshots[],
  opts: { window: string; nowMs: number; byDay?: boolean },
): UsageRollup {
  const parsed = parseWindow(opts.window)
  if ("error" in parsed) {
    throw new Error(`rollupUsage: invalid window "${opts.window}": ${parsed.error}`)
  }
  const windowMs = parsed.ms
  const nowMs = opts.nowMs
  const windowStartMs = nowMs - windowMs

  const total = emptyBucket()
  const byProfileEntries: Array<{ key: string; bucket: UsageBucket }> = []
  const byModelEntries: Array<{ key: string; bucket: UsageBucket }> = []
  const byHarnessEntries: Array<{ key: string; bucket: UsageBucket }> = []
  const byTypeEntries: Array<{ key: string; bucket: UsageBucket }> = []
  const byDayEntries: Array<{ key: string; bucket: UsageBucket }> = []
  // Timing counters, summed per bucket key. They travel beside the buckets
  // because a rate is a quotient of sums: the groups have to be added up
  // before anything is divided, so they cannot ride inside a summable bucket.
  let totalSums: SpeedSums | undefined
  const profileSums = new Map<string, SpeedSums>()
  const modelSums = new Map<string, SpeedSums>()
  const harnessSums = new Map<string, SpeedSums>()
  const typeSums = new Map<string, SpeedSums>()
  const daySums = new Map<string, SpeedSums>()
  let sessionsConsidered = 0

  for (const session of sessions) {
    // Sort ascending by parsed timestamp; drop unparseable timestamps.
    const sorted = session.snapshots
      .map(s => ({ s, tsMs: Date.parse(s.ts) }))
      .filter(({ tsMs }) => !Number.isNaN(tsMs))
      .sort((a, b) => a.tsMs - b.tsMs)

    const inWindow = sorted.filter(({ tsMs }) => tsMs >= windowStartMs && tsMs <= nowMs)
    const latestEntry = inWindow[inWindow.length - 1]
    if (latestEntry === undefined) continue // no in-window snapshot → not counted

    sessionsConsidered++

    const latest = latestEntry.s
    // Baseline = last snapshot strictly before the window start (undefined when
    // the session's first snapshot is inside the window → baseline 0).
    const beforeWindow = sorted.filter(({ tsMs }) => tsMs < windowStartMs)
    const baseline = beforeWindow[beforeWindow.length - 1]?.s

    const bucket = windowBucket(latest, baseline)
    const sums = windowSpeedSums(latest, baseline)
    if (sums !== undefined) {
      if (totalSums === undefined) totalSums = { ...sums }
      else addSpeedSums(totalSums, sums)
      addSpeedSumsFor(profileSums, session.profileRef ?? "unknown", sums)
      addSpeedSumsFor(harnessSums, session.harness ?? "unknown", sums)
      addSpeedSumsFor(modelSums, latest.model ?? "unknown", sums)
      addSpeedSumsFor(typeSums, session.type ?? "local", sums)
    }

    if (opts.byDay) {
      // Walk the in-window snapshots once, closing a day each time the UTC
      // date changes: the day's value is its last snapshot minus the previous
      // day's last snapshot (or the pre-window baseline for the first day), so
      // the days of a session sum to its window value. Spend between two
      // snapshots lands on the day of the later one.
      let prev = baseline
      for (let i = 0; i < inWindow.length; i++) {
        const cur = inWindow[i]!
        const next = inWindow[i + 1]
        if (next && utcDay(next.tsMs) === utcDay(cur.tsMs)) continue
        const day = utcDay(cur.tsMs)
        byDayEntries.push({ key: day, bucket: windowBucket(cur.s, prev) })
        const dayWindowSums = windowSpeedSums(cur.s, prev)
        if (dayWindowSums !== undefined) addSpeedSumsFor(daySums, day, dayWindowSums)
        prev = cur.s
      }
    }

    addInto(total, bucket)
    byProfileEntries.push({ key: session.profileRef ?? "unknown", bucket })
    byHarnessEntries.push({ key: session.harness ?? "unknown", bucket })
    byModelEntries.push({ key: latest.model ?? "unknown", bucket })
    byTypeEntries.push({ key: session.type ?? "local", bucket })
  }

  return {
    window: opts.window,
    windowMs,
    basis: "local-estimate",
    now: new Date(nowMs).toISOString(),
    windowStart: new Date(windowStartMs).toISOString(),
    total: withSpeed(total, totalSums),
    byProfile: groupBy(byProfileEntries, "profileRef").map(entry =>
      withSpeed(entry, profileSums.get(entry.profileRef)),
    ),
    byModel: groupBy(byModelEntries, "model").map(entry =>
      withSpeed(entry, modelSums.get(entry.model)),
    ),
    byHarness: groupBy(byHarnessEntries, "harness").map(entry =>
      withSpeed(entry, harnessSums.get(entry.harness)),
    ),
    byType: (groupBy(byTypeEntries, "type") as Array<{ type: SessionType } & UsageBucket>).map(
      entry => withSpeed(entry, typeSums.get(entry.type)),
    ),
    ...(opts.byDay
      ? {
          byDay: groupBy(byDayEntries, "day")
            .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
            .map(entry => withSpeed(entry, daySums.get(entry.day))),
        }
      : {}),
    sessionsConsidered,
  }
}
