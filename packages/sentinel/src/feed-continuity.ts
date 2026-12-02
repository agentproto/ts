/**
 * Continuity of a feed across an outage (AIP-60, feeds; alert vocabulary AIP-76).
 *
 * Three situations, one controller:
 *
 *  - the daemon was stopped, or its tunnel dropped: at boot and when the tunnel
 *    registry reports a change, the feed is evaluated. An address that is gone
 *    for certain moves the feed to `degraded` at once (no waiting for a check);
 *  - the machine has no public address at all (no tunnel, no pinned URL): the
 *    feed is `poll-only`, never alerts, and leaves that state by itself the
 *    moment a designated address appears;
 *  - the address is back and proven: the held subscription is re-pointed, then
 *    the history since the last healthy moment is recovered. A source that
 *    reports its deliveries gets them asked for again (events come back marked
 *    `replayed`); a stretch older than the source's retention is covered by a
 *    snapshot and an explicit gap, never by invented history. A source with
 *    neither delivery history nor catch-up gets the explicit gap for the whole
 *    stretch.
 *
 * `lastHealthyAt` and `lastIngressAt` are persisted on the feed so a restart
 * knows where to resume from.
 */

import type { DeliverySupervisor } from "./delivery-supervisor.js"
import type { FeedRecord, FeedRegistry } from "./sentinel-feeds.js"
import type { SentinelEvent, SourceFeedCapabilities } from "./sentinel-providers/types.js"

const MIN_MS = 60_000

/** A stretch of history the source could not give back. */
export interface FeedGap {
  feedKey: string
  /** ISO times. */
  from: string
  to: string
  /** The source's retention; absent when the source does not report one. */
  retentionMs?: number
  /** Events the snapshot recovered in place of the missing history. */
  snapshotEvents: number
}

export interface FeedContinuityOptions {
  feeds: FeedRegistry
  supervisor: Pick<DeliverySupervisor, "check" | "degradeNow">
  /** The push adapter of a feed (delivery health, redelivery, retention). */
  adapter(feed: FeedRecord): SourceFeedCapabilities | undefined | Promise<SourceFeedCapabilities | undefined>
  /** The adapter able to snapshot the feed's scope (the poller's). */
  snapshotAdapter?(feed: FeedRecord): SourceFeedCapabilities | undefined | Promise<SourceFeedCapabilities | undefined>
  /** True while the daemon is still relaunching its autostart tunnels: a missing
   *  address is then not a lost one, whatever evaluation asks. */
  restoring?(): boolean
  /** Why there is no address when it is more than "none designated" (several candidates). */
  noAddressReason?(): string | undefined
  /** Is a public address designated right now (pinned URL, config, or an active tunnel)? */
  hasAddress(): boolean
  /** Does the designated address provably reach this daemon? Absent = assume yes. */
  addressProven?(): boolean
  /** Re-point the held subscriptions at the designated address (the provider's `repointAll`). */
  repoint?(): Promise<unknown>
  /** Re-attach what could not be attached while there was no address (poll-only → push). */
  resumeAttach?(): Promise<unknown>
  /** Hand events recovered by a snapshot to the feed's subscribers (as `replayed`). */
  deliverReplayed?(feed: FeedRecord, events: readonly SentinelEvent[]): Promise<void> | void
  /** Tell the subscribers history is missing. */
  notifyGap?(feed: FeedRecord, gap: FeedGap): Promise<void> | void
  nowMs?: () => number
  /** Overlap before the last healthy moment. Default 60 s. */
  marginMs?: number
  /** Minimum spacing of the persisted `lastIngressAt` writes. Default 30 s. */
  ingressWriteEveryMs?: number
  log?: (line: string) => void
}

export type ContinuityAction = "poll-only" | "degraded" | "caught-up" | "waiting" | "unchanged"

export interface ContinuityResult {
  feedKey: string
  action: ContinuityAction
  /** For `waiting`: what the feed waits for. */
  reason?: "no-address" | "unproven"
  /** `redelivered` count of the catch-up check, when one ran. */
  redelivered?: number
  gap?: FeedGap
}

export interface FeedContinuity {
  /** A verified request just reached this feed's ingress. */
  noteIngress(feedKey: string): void
  /** Evaluate every feed that has subscribers (boot, tunnel change, proof change). At `boot`
   *  a feed that looks healthy on paper is caught up too: the daemon may have been down. */
  evaluate(options?: { boot?: boolean }): Promise<ContinuityResult[]>
  /** Recover one feed's history now. */
  catchUp(feedKey: string): Promise<ContinuityResult>
  /** Whether a feed's push address is known to be down (feeds the supervisor's `hold`). */
  isHeld(feed: FeedRecord): boolean
}

const iso = (ms: number): string => new Date(ms).toISOString()

export function createFeedContinuity(opts: FeedContinuityOptions): FeedContinuity {
  const nowMs = opts.nowMs ?? Date.now
  const margin = opts.marginMs ?? MIN_MS
  const ingressEvery = opts.ingressWriteEveryMs ?? 30_000
  const log = opts.log ?? (() => {})
  const lastWrite = new Map<string, number>()
  const caughtUpFor = new Map<string, string>()

  const setState = (key: string, state: FeedRecord["state"]): FeedRecord | undefined => {
    const fresh = opts.feeds.get(key)
    if (!fresh) return undefined
    if (fresh.state === state) return fresh
    const next = { ...fresh, state, stateSince: iso(nowMs()) }
    opts.feeds.put(next)
    return next
  }

  /** A feed with a held source subscription lost its address; one that never had
   *  a subscription is a poller's and simply has no push to lose. */
  const hadPush = (feed: FeedRecord): boolean => !!feed.subscription && feed.subscription.origin !== ""

  /** Where to resume from: the last moment the feed was proven healthy, else the
   *  last verified request, else the feed's creation. */
  const sinceOf = (feed: FeedRecord): number => {
    const mark = [feed.lastHealthyAt, feed.lastIngressAt, feed.createdAt].map(v => (v ? Date.parse(v) : NaN)).find(n => Number.isFinite(n))
    return (mark ?? nowMs()) - margin
  }

  async function doCatchUp(feedKey: string): Promise<ContinuityResult> {
    const feed = opts.feeds.get(feedKey)
    if (!feed) return { feedKey, action: "unchanged" }
    const now = nowMs()
    const since = sinceOf(feed)
    const caps = await opts.adapter(feed)
    const retention = caps?.retentionMs
    let gap: FeedGap | undefined
    let redelivered: number | undefined

    if (caps?.deliveryHealth) {
      const beyond = retention !== undefined && now - since > retention
      const checked = await opts.supervisor.check(feedKey, { sinceMs: beyond ? now - retention : since })
      redelivered = checked.redelivered
      if (beyond && retention !== undefined) {
        const snap = await (opts.snapshotAdapter ? opts.snapshotAdapter(feed) : undefined)
        let events: SentinelEvent[] = []
        let cursor = feed.cursor
        if (snap?.snapshotPoll) {
          try {
            const res = await snap.snapshotPoll(feedKey, feed.cursor)
            events = res.events.map(e => (e.replayed ? e : { ...e, replayed: true }))
            cursor = res.cursor
          } catch (err) {
            log(`[feed-continuity] ${feedKey}: snapshot failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
        gap = { feedKey, from: iso(since), to: iso(now - retention), retentionMs: retention, snapshotEvents: events.length }
        const fresh = opts.feeds.get(feedKey) ?? feed
        const updated: FeedRecord = { ...fresh, ...(cursor !== undefined ? { cursor } : {}), lastGap: { from: gap.from, to: gap.to, at: iso(now) } }
        opts.feeds.put(updated)
        if (events.length > 0) await opts.deliverReplayed?.(updated, events)
        await opts.notifyGap?.(updated, gap)
      }
    } else if (caps?.catchUp) {
      const res = await caps.catchUp(feedKey, feed.cursor)
      const fresh = opts.feeds.get(feedKey) ?? feed
      const updated: FeedRecord = { ...fresh, cursor: res.cursor }
      if (res.gap) {
        gap = { feedKey, from: iso(since), to: iso(now), ...(retention !== undefined ? { retentionMs: retention } : {}), snapshotEvents: 0 }
        updated.lastGap = { from: gap.from, to: gap.to, at: iso(now) }
      }
      opts.feeds.put(updated)
      if (res.events.length > 0) await opts.deliverReplayed?.(updated, res.events)
      if (gap) await opts.notifyGap?.(updated, gap)
    } else if (caps && (feed.lastHealthyAt || feed.lastIngressAt)) {
      // A source with no delivery history and no catch-up (a plain signed
      // webhook): the stretch since the last healthy moment cannot be recovered
      // and nothing is invented. The gap is recorded and announced, as such. Only
      // when the feed had a verified moment to lose: a feed that never received
      // anything (first address of a poll-only feed) has no gap.
      gap = { feedKey, from: iso(since), to: iso(now), ...(retention !== undefined ? { retentionMs: retention } : {}), snapshotEvents: 0 }
      const fresh = opts.feeds.get(feedKey) ?? feed
      const updated: FeedRecord = { ...fresh, lastGap: { from: gap.from, to: gap.to, at: iso(now) } }
      opts.feeds.put(updated)
      await opts.notifyGap?.(updated, gap)
    }

    // History is recovered: hand over to the supervisor's clean checks, which
    // bring the feed back to `healthy` (and raise `recovered`).
    const cur = opts.feeds.get(feedKey)
    if (cur && (cur.state === "degraded" || cur.state === "poll-only")) setState(feedKey, "recovering")
    return { feedKey, action: "caught-up", ...(redelivered !== undefined ? { redelivered } : {}), ...(gap ? { gap } : {}) }
  }

  async function evaluateFeed(feed: FeedRecord, prepare: () => Promise<void>, boot: boolean): Promise<ContinuityResult> {
    const key = feed.key
    if (!opts.hasAddress()) {
      caughtUpFor.delete(key)
      // A late address after a boot pass that found none is a fresh (non-boot)
      // evaluation, not a boot: the feed then follows its normal supervision, which
      // redelivers what the source lists as failed or absent since the last check.
      // The boot-only catch-up exists for a daemon that was itself stopped, which a
      // later trigger cannot tell apart from a tunnel that only came up late.
      if (hadPush(feed)) {
        // At boot, or while the autostart tunnels are still being relaunched, the address
        // may simply not be back yet: not a lost address.
        if (boot || opts.restoring?.()) return { feedKey: key, action: "waiting", reason: "no-address" }
        // The address was ours and is gone: certain, so no waiting for a check.
        if (feed.state === "degraded" || feed.state === "poll-only") return { feedKey: key, action: "unchanged" }
        opts.supervisor.degradeNow(key, opts.noAddressReason?.() ?? "the designated public address is gone (tunnel down or removed)")
        return { feedKey: key, action: "degraded" }
      }
      // Nothing to push to, nothing to lose: shown as it is, never alerted.
      if (feed.state !== "poll-only") {
        setState(key, "poll-only")
        return { feedKey: key, action: "poll-only" }
      }
      return { feedKey: key, action: "unchanged" }
    }

    // An address exists. A poll-only feed leaves that state quietly.
    let current = feed
    if (current.state === "poll-only") current = setState(key, "degraded") ?? current
    const needsRecovery = current.state === "degraded" || current.state === "recovering" || current.state === "suspect"
    if (!needsRecovery && !(boot && hadPush(current))) return { feedKey: key, action: "unchanged" }
    if (opts.addressProven && !opts.addressProven()) return { feedKey: key, action: "waiting", reason: "unproven" }

    // Proof first, then re-point, then history.
    const stamp = `${current.state}@${current.stateSince}`
    if (caughtUpFor.get(key) === stamp) return { feedKey: key, action: "unchanged" }
    caughtUpFor.set(key, stamp)
    await prepare()
    try {
      const res = await doCatchUp(key)
      const after = opts.feeds.get(key)
      if (after) caughtUpFor.set(key, `${after.state}@${after.stateSince}`)
      return res
    } catch (err) {
      caughtUpFor.delete(key)
      log(`[feed-continuity] ${key}: catch-up failed: ${err instanceof Error ? err.message : String(err)}`)
      return { feedKey: key, action: "waiting" }
    }
  }

  return {
    noteIngress(feedKey) {
      const now = nowMs()
      if (now - (lastWrite.get(feedKey) ?? 0) < ingressEvery) return
      const feed = opts.feeds.get(feedKey)
      if (!feed) return
      lastWrite.set(feedKey, now)
      opts.feeds.put({ ...feed, lastIngressAt: iso(now) })
    },
    async evaluate(options) {
      const out: ContinuityResult[] = []
      // Attach and re-point are global: once per evaluation, however many feeds recover.
      let prepared: Promise<void> | undefined
      const prepare = (): Promise<void> =>
        (prepared ??= (async () => {
          try {
            await opts.resumeAttach?.()
            await opts.repoint?.()
          } catch (err) {
            log(`[feed-continuity] re-point failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        })())
      for (const feed of opts.feeds.list()) {
        if (feed.subscribers.length === 0) continue
        out.push(await evaluateFeed(feed, prepare, options?.boot === true))
      }
      return out
    },
    // No feed lock here: the supervisor's own check takes it.
    catchUp: feedKey => doCatchUp(feedKey),
    isHeld: feed => !opts.hasAddress() && hadPush(feed),
  }
}
