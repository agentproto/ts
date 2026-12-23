/**
 * The shared fallback poller of a feed (AIP-60 feeds; plan §E7).
 *
 * One poller per FEED — never per sentinel, never per agent — active only
 * while the feed's push cannot carry the events: the feed is `degraded`,
 * `recovering` or `poll-only`, or it has no push subscription at all (a
 * poller's feed — nothing to wait for). One `snapshotPoll(scope)` call per
 * feed per minute at most; every sentinel watching the feed's scope
 * (`github:o/r`, `github:o/r#N`, `github:o/r*`) is served by that one
 * snapshot and filtered by its own matcher downstream.
 *
 * Two budgets sit on top of the per-feed floor:
 *
 *  - a global ceiling per source identity (all feeds of `github` together):
 *    120 fallback polls per rolling hour (the plan's proposed value, kept —
 *    to be revisited after a week of E1 measurements). A feed whose every
 *    subscriber is dead is never polled — a snapshot delivered to nobody
 *    would spend the budget for nothing;
 *  - the `#3079` backoff, kept: 15 minutes after a rate limit, an
 *    exponential retry otherwise (30 s base, 5 min cap).
 *
 * The per-feed snapshot cursor is persisted on the feed record (`pollCursor`)
 * so a restart resumes the diffing baseline instead of re-baselining over a
 * state change. The floor, the failure backoff and the hourly window live in
 * memory: losing them only re-polls once (bounded by the floor and the cap).
 */

import type { FeedRecord, FeedRegistry, FeedState } from "./sentinel-feeds.js"
import type { SentinelEvent, SnapshotPollHint, SourceCatchUp } from "./sentinel-providers/types.js"

/** Feed states whose push cannot carry the events: the fallback poller runs. */
export const FALLBACK_FEED_STATES: readonly FeedState[] = ["degraded", "recovering", "poll-only"]

/** Minimum gap between two snapshot polls of one feed. */
export const FALLBACK_POLL_MIN_INTERVAL_MS = 60_000

/** Global fallback-poll ceiling per source identity, all feeds together. */
export const FALLBACK_POLLS_PER_HOUR = 120

/** A rate limit does not clear in 30 s: wait it out (`#3079`). */
export const FALLBACK_RATE_LIMIT_BACKOFF_MS = 900_000

/** Consecutive ticks a snapshot cursor is held for a watcher that reports an
 *  unparkable failure (`failed: true`), before it moves on regardless. A
 *  failure the host can park durably is reported as handled and never holds. */
export const FALLBACK_MAX_HELD_TICKS = 5

const DEFAULT_BACKOFF_BASE_MS = 30_000
const DEFAULT_BACKOFF_CAP_MS = 300_000
const HOUR_MS = 3_600_000

const isRateLimited = (err: unknown): boolean =>
  /HTTP 429|rate limit|secondary rate|abuse detection/i.test(err instanceof Error ? err.message : String(err))

/** Whether the feed's fallback poller may act: the push cannot carry the
 *  events (a fallback state), or there is nothing to push to at all (no
 *  subscription — a poller's feed, shown `poll-only` when no address exists). */
export function feedFallbackActive(feed: FeedRecord): boolean {
  return FALLBACK_FEED_STATES.includes(feed.state) || !feed.subscription
}

/** The adapter able to snapshot one feed's scope (`snapshotPoll`). */
export interface FeedSnapshotAdapter {
  snapshotPoll(feedKey: string, cursor: string | undefined, hint?: SnapshotPollHint): Promise<SourceCatchUp>
}

export interface FeedPollResult {
  feedKey: string
  action: "polled" | "deferred" | "skipped" | "error"
  reason?:
    | "floor"
    | "hourly-cap"
    | "rate-limit"
    | "push-is-the-path"
    | "no-subscriber"
    | "no-adapter"
    | "unknown-feed"
    /** The snapshot ran, but a watcher reported a failure the host could not
     *  park: the cursor was held (at most `FALLBACK_MAX_HELD_TICKS` ticks in a
     *  row) and the events are re-offered next tick. */
    | "delivery-failed"
  /** Snapshot events returned (a polled feed). */
  events?: number
  /** Watchers the snapshot was handed to. */
  delivered?: number
  error?: string
}

export interface FeedPollerTickInput {
  /** Watchers of a feed. Default: the feed record's own `subscribers`. */
  subscribersOf?(feed: FeedRecord): readonly string[]
  /** Whether this feed's fallback may act now — the gate. Default
   *  `feedFallbackActive(feed)`; a host whose feed also carries poll-only
   *  watchers (a provider without push, e.g. `local-gh` on a feed that has a
   *  healthy webhook subscription) overrides it to true. */
  fallbackActive?(feed: FeedRecord): boolean
  /** What the feed's watchers need, handed to the snapshot (see `SnapshotPollHint`). */
  snapshotHint?(feed: FeedRecord): SnapshotPollHint | undefined
}

export interface FeedPollerStats {
  /** Fallback polls of the last hour, per source identity and per feed. */
  lastHourBySource: Record<string, number>
  lastHourByFeed: Record<string, number>
  /** Global ceiling in force. */
  hourlyCapPerSource: number
}

export interface FeedPollerOptions {
  feeds: FeedRegistry
  /** The adapter able to snapshot a feed's scope; `undefined` for a source
   *  with no snapshot (the feed is skipped, never simulated). */
  snapshotAdapter(feed: FeedRecord): FeedSnapshotAdapter | undefined | Promise<FeedSnapshotAdapter | undefined>
  /** Hand the snapshot's events to one watcher (the runtime's delivery
   *  pipeline — the matcher filters, the dedup drops the already-seen).
   *  A watcher whose delivery fails is expected to PARK its events durably and
   *  resolve normally, so that one failing watcher does not hold the cursor of
   *  the others; resolving `{ failed: true }` means "could not park". */
  deliver(sentinelId: string, events: readonly SentinelEvent[]): Promise<unknown>
  /** A subscriber counts as live (a feed whose every subscriber is dead is
   *  never polled). Default: all are. */
  subscriberAlive?(sentinelId: string): boolean
  nowMs?: () => number
  /** Minimum gap between two polls of one feed. Default 60 s. */
  minIntervalMs?: number
  /** Global ceiling per source identity, all feeds. Default 120/h. */
  hourlyCapPerSource?: number
  backoffBaseMs?: number
  backoffCapMs?: number
  /** Backoff after a rate limit. Default 15 min (`#3079`). */
  rateLimitBackoffMs?: number
  log?: (line: string) => void
}

export interface FeedPoller {
  /** Poll every feed whose fallback is due, under the per-feed floor and the
   *  global hourly cap. Feeds whose every subscriber is dead are never
   *  polled. */
  tick(input?: FeedPollerTickInput): Promise<FeedPollResult[]>
  /** Ask one feed for a snapshot now — still under the floor, the cap and the
   *  backoff (what `sentinel_poll_now` goes through). */
  pollNow(feedKey: string, input?: FeedPollerTickInput): Promise<FeedPollResult>
  /** Whether a feed is due right now (without polling it). */
  isDue(feed: FeedRecord, watchers?: readonly string[], active?: boolean): boolean
  stats(): FeedPollerStats
}

interface FeedPollState {
  cursor?: string
  /** ms epoch the next poll of this feed may run at (floor or backoff). */
  nextPollAtMs: number
  failures: number
  /** Consecutive ticks the cursor was held for an unparkable failure. */
  held?: number
  /** The current backoff is a rate limit's, not a plain failure's. */
  rateLimited?: boolean
  lastError?: string
}

export function createFeedPoller(opts: FeedPollerOptions): FeedPoller {
  const nowMs = opts.nowMs ?? Date.now
  const minInterval = opts.minIntervalMs ?? FALLBACK_POLL_MIN_INTERVAL_MS
  const cap = opts.hourlyCapPerSource ?? FALLBACK_POLLS_PER_HOUR
  const baseMs = opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
  const capMs = opts.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS
  const rateLimitMs = opts.rateLimitBackoffMs ?? FALLBACK_RATE_LIMIT_BACKOFF_MS
  const log = opts.log ?? (() => {})
  const alive = opts.subscriberAlive ?? (() => true)

  const states = new Map<string, FeedPollState>()
  const pollsBySource = new Map<string, number[]>()
  const pollsByFeed = new Map<string, number[]>()

  const stateOf = (key: string): FeedPollState => states.get(key) ?? { nextPollAtMs: 0, failures: 0 }

  const rolling = (map: Map<string, number[]>, key: string): number => {
    const now = nowMs()
    const kept = (map.get(key) ?? []).filter(t => now - t < HOUR_MS)
    map.set(key, kept)
    return kept.length
  }

  const recordPoll = (feed: FeedRecord): void => {
    for (const [map, key] of [[pollsBySource, feed.source], [pollsByFeed, feed.key]] as const) {
      const arr = map.get(key) ?? []
      arr.push(nowMs())
      map.set(key, arr)
    }
  }

  function isDue(feed: FeedRecord, watchers?: readonly string[], active?: boolean): boolean {
    if (!(active ?? feedFallbackActive(feed))) return false
    const subs = watchers ?? feed.subscribers
    if (subs.length === 0) return false
    if (nowMs() < stateOf(feed.key).nextPollAtMs) return false
    if (rolling(pollsBySource, feed.source) >= cap) return false
    return true
  }

  async function pollFeed(feed: FeedRecord, watchers: readonly string[], active: boolean, hint?: SnapshotPollHint): Promise<FeedPollResult> {
    if (!active) return { feedKey: feed.key, action: "skipped", reason: "push-is-the-path" }
    if (watchers.length === 0) return { feedKey: feed.key, action: "skipped", reason: "no-subscriber" }
    const state = stateOf(feed.key)
    const started = nowMs()
    if (started < state.nextPollAtMs) return { feedKey: feed.key, action: "deferred", reason: state.rateLimited ? "rate-limit" : "floor" }
    if (rolling(pollsBySource, feed.source) >= cap) return { feedKey: feed.key, action: "deferred", reason: "hourly-cap" }
    let adapter: FeedSnapshotAdapter | undefined
    try {
      adapter = await opts.snapshotAdapter(feed)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log(`[feed-poller] ${feed.key}: snapshot adapter failed to resolve: ${message}`)
      return { feedKey: feed.key, action: "error", error: message }
    }
    if (!adapter?.snapshotPoll) return { feedKey: feed.key, action: "skipped", reason: "no-adapter" }
    // First poll of this feed in this process: resume the persisted baseline.
    const cursor = state.cursor ?? opts.feeds.get(feed.key)?.pollCursor

    try {
      const res = await adapter.snapshotPoll(feed.key, cursor, hint)
      // The snapshot is spent whether or not the deliveries land: the hourly
      // cap counts REAL calls, so the poll is recorded unconditionally.
      recordPoll(feed)
      // The snapshot is handed to every watcher and the cursor moves on: a
      // watcher whose delivery failed has parked its own events durably (the
      // host's `deliver`), so it must not make the others re-read, or hold a
      // repository's baseline forever. Only a failure the host could not park
      // (`failed: true`) holds the cursor, for a bounded number of ticks; the
      // dedup drops what was already delivered to the others.
      const results = []
      for (const id of watchers) results.push(await opts.deliver(id, res.events))
      const anyFailed = results.some(r => (r as { failed?: boolean } | undefined)?.failed === true)
      const held = (state.held ?? 0) + 1
      const hold = anyFailed && held <= FALLBACK_MAX_HELD_TICKS
      if (!hold) {
        if (anyFailed) log(`[feed-poller] ${feed.key}: a delivery still failing after ${FALLBACK_MAX_HELD_TICKS} ticks — cursor moves on`)
        states.set(feed.key, { cursor: res.cursor, nextPollAtMs: started + minInterval, failures: 0 })
        const fresh = opts.feeds.get(feed.key)
        if (fresh) opts.feeds.put({ ...fresh, pollCursor: res.cursor })
      } else {
        states.set(feed.key, { ...(cursor !== undefined ? { cursor } : {}), nextPollAtMs: started + minInterval, failures: state.failures, held })
        log(`[feed-poller] ${feed.key}: a watcher's delivery failed (not parked): cursor held, events re-offered next tick`)
      }
      return { feedKey: feed.key, action: "polled", events: res.events.length, delivered: results.length, ...(hold ? { reason: "delivery-failed" as const } : {}) }
    } catch (err) {
      const failures = state.failures + 1
      const message = err instanceof Error ? err.message : String(err)
      const exponential = Math.min(baseMs * 2 ** (failures - 1), capMs)
      const backoff = isRateLimited(err) ? Math.max(exponential, rateLimitMs) : exponential
      states.set(feed.key, {
        ...(cursor !== undefined ? { cursor } : {}),
        nextPollAtMs: started + backoff,
        failures,
        ...(isRateLimited(err) ? { rateLimited: true } : {}),
        lastError: message,
      })
      log(`[feed-poller] ${feed.key}: snapshot failed: ${message} — retry in ${Math.round(backoff / 1000)} s`)
      return { feedKey: feed.key, action: "error", error: message, ...(isRateLimited(err) ? { reason: "rate-limit" as const } : {}) }
    }
  }

  const watchersOf = (feed: FeedRecord, input?: FeedPollerTickInput): readonly string[] => input?.subscribersOf?.(feed) ?? feed.subscribers

  return {
    async tick(input) {
      // Only feeds somebody live is waiting on poll: a feed whose every
      // subscriber is dead would spend the global budget delivering to
      // nobody. A host-level `fallbackActive` override (poll-only watchers
      // on the feed) wins over the default gate.
      const active = (f: FeedRecord): boolean => input?.fallbackActive?.(f) ?? feedFallbackActive(f)
      const candidates = opts.feeds.list().filter(f => active(f) && watchersOf(f, input).some(id => alive(id)))
      const out: FeedPollResult[] = []
      for (const feed of candidates) out.push(await pollFeed(feed, watchersOf(feed, input), active(feed), input?.snapshotHint?.(feed)))
      return out
    },

    async pollNow(feedKey, input) {
      const feed = opts.feeds.get(feedKey)
      if (!feed) return { feedKey, action: "skipped", reason: "unknown-feed" }
      return pollFeed(feed, watchersOf(feed, input), input?.fallbackActive?.(feed) ?? feedFallbackActive(feed), input?.snapshotHint?.(feed))
    },

    isDue: (feed, watchers, active) => isDue(feed, watchers, active),

    stats() {
      const bySource: Record<string, number> = {}
      for (const source of new Set([...pollsBySource.keys()])) bySource[source] = rolling(pollsBySource, source)
      const byFeed: Record<string, number> = {}
      for (const key of new Set([...pollsByFeed.keys()])) byFeed[key] = rolling(pollsByFeed, key)
      return { lastHourBySource: bySource, lastHourByFeed: byFeed, hourlyCapPerSource: cap }
    },
  }
}
