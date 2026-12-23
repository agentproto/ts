/**
 * The shared fallback poller of a feed (AIP-60 feeds, plan §E7): one
 * snapshot per feed per minute, a global hourly cap per source identity with
 * priority to feeds with live subscribers, the `#3079` rate-limit backoff,
 * and the gate (fallback states, or no push subscription at all).
 */

import { afterEach, describe, expect, it } from "vitest"

import { createFeedRegistry, type FeedRecord, type FeedRegistry } from "../sentinel-feeds.js"
import {
  createFeedPoller,
  feedFallbackActive,
  FALLBACK_MAX_HELD_TICKS,
  FALLBACK_POLLS_PER_HOUR,
  type FeedPollerOptions,
} from "../sentinel-feed-poller.js"
import type { SentinelEvent, SourceCatchUp } from "../sentinel-providers/types.js"

const MIN = 60_000
let now = 1_000_000

afterEach(() => {
  now = 1_000_000
})

const clock = { nowMs: () => now }

function feedsOf(...records: Partial<FeedRecord>[]): FeedRegistry {
  const feeds = createFeedRegistry({ persist: false, nowMs: () => now })
  for (const r of records) {
    feeds.put({
      key: "github:o/r",
      source: "github",
      scope: "o/r",
      state: "unverified",
      stateSince: new Date(now).toISOString(),
      subscribers: [],
      seenNatural: {},
      createdAt: new Date(now).toISOString(),
      ...r,
    } as FeedRecord)
  }
  return feeds
}

interface RigCalls {
  snapshots: Array<{ feedKey: string; cursor: string | undefined }>
  delivered: Array<{ sentinelId: string; eventIds: string[] }>
}

function rig(opts: {
  feeds: FeedRegistry
  /** Snapshot result (or thrown error) per call, by feed key. */
  snapshot?(feedKey: string, cursor: string | undefined): Promise<SourceCatchUp>
  alive?: (sentinelId: string) => boolean
}): { poller: ReturnType<typeof createFeedPoller>; calls: RigCalls } {
  const calls: RigCalls = { snapshots: [], delivered: [] }
  const options: FeedPollerOptions = {
    feeds: opts.feeds,
    snapshotAdapter: feed => ({
      snapshotPoll: async (feedKey, cursor) => {
        calls.snapshots.push({ feedKey, cursor })
        if (!opts.snapshot) return { events: [], cursor: cursor ?? "c1" }
        return opts.snapshot(feedKey, cursor)
      },
    }),
    deliver: async (sentinelId, events: readonly SentinelEvent[]) => {
      calls.delivered.push({ sentinelId, eventIds: events.map(e => e.id) })
    },
    ...(opts.alive ? { subscriberAlive: opts.alive } : {}),
    ...clock,
  }
  return { poller: createFeedPoller(options), calls }
}

const evt = (id: string): SentinelEvent =>
  ({
    specversion: "1.0",
    id,
    source: "x",
    type: "t",
    subject: "github:o/r#1",
    time: new Date(now).toISOString(),
    datacontenttype: "application/json",
    data: {},
    summary: "s",
    subjects: ["github:o/r#1"],
    terminal: false,
    replayed: true,
  }) as SentinelEvent

describe("feed fallback poller", () => {
  it("the gate opens only on a fallback state or a feed with no push subscription", () => {
    const feeds = feedsOf(
      { key: "github:o/r", source: "github", scope: "o/r", state: "healthy", subscription: { routeKey: "k", hookId: 1, secret: "s", origin: "https://hooks.example.com" } },
      { key: "github:o/r2", source: "github", scope: "o/r2", state: "unverified", subscription: { routeKey: "k2", hookId: 2, secret: "s", origin: "https://hooks.example.com" } },
      { key: "github:o/r3", source: "github", scope: "o/r3", state: "unverified" },
      { key: "github:o/r4", source: "github", scope: "o/r4", state: "degraded", subscription: { routeKey: "k4", hookId: 4, secret: "s", origin: "https://hooks.example.com" } },
    )
    expect(feedFallbackActive(feeds.get("github:o/r")!)).toBe(false)
    expect(feedFallbackActive(feeds.get("github:o/r2")!)).toBe(false)
    expect(feedFallbackActive(feeds.get("github:o/r3")!)).toBe(true)
    expect(feedFallbackActive(feeds.get("github:o/r4")!)).toBe(true)
  })

  it("polls one feed once per minute, whatever the tick rate, and hands the snapshot to every watcher", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "degraded", subscribers: [] })
    const { poller, calls } = rig({
      feeds,
      snapshot: async (_key, cursor) => ({ events: [evt("e1")], cursor: cursor ? `${cursor}+` : "c1" }),
    })
    // Ticking twice a minute must not double the polls.
    for (let i = 0; i < 4; i++) {
      await poller.tick({ subscribersOf: () => ["sen_a", "sen_b"] })
      now += MIN / 2
    }
    expect(calls.snapshots).toHaveLength(2)
    // Two polls x two watchers.
    expect(calls.delivered).toEqual([
      { sentinelId: "sen_a", eventIds: ["e1"] },
      { sentinelId: "sen_b", eventIds: ["e1"] },
      { sentinelId: "sen_a", eventIds: ["e1"] },
      { sentinelId: "sen_b", eventIds: ["e1"] },
    ])
    // The snapshot cursor is persisted on the feed (a restart resumes the
    // baseline) and feeds the next poll.
    expect(feeds.get("github:o/r")?.pollCursor).toBe("c1+")
    // The second poll resumes the first poll's cursor.
    expect(calls.snapshots[1]).toMatchObject({ cursor: "c1" })
  })

  it("the first poll of a feed takes its baseline from the persisted cursor", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "poll-only", pollCursor: "restored" })
    const { poller, calls } = rig({ feeds, snapshot: async (_k, cursor) => ({ events: [], cursor: cursor ?? "x" }) })
    await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(calls.snapshots[0]).toMatchObject({ cursor: "restored" })
  })

  it("healthy feed with a push subscription: no fallback poll at all", async () => {
    const feeds = feedsOf({
      key: "github:o/r",
      source: "github",
      scope: "o/r",
      state: "healthy",
      subscription: { routeKey: "k", hookId: 1, secret: "s", origin: "https://hooks.example.com" },
    })
    const { poller, calls } = rig({ feeds })
    for (let i = 0; i < 60; i++) {
      await poller.tick({ subscribersOf: () => ["sen_a"] })
      now += MIN
    }
    expect(calls.snapshots).toHaveLength(0)
    expect(poller.stats().lastHourBySource).toEqual({})
  })

  it("the global hourly cap per source is shared across feeds, live-subscriber feeds polled first", async () => {
    const feeds = feedsOf(
      { key: "github:o/r1", source: "github", scope: "o/r1", state: "degraded" },
      { key: "github:o/r2", source: "github", scope: "o/r2", state: "degraded" },
      { key: "github:o/r3", source: "github", scope: "o/r3", state: "poll-only" },
    )
    const { poller, calls } = rig({
      feeds,
      snapshot: async (_k, cursor) => ({ events: [], cursor: cursor ?? "c" }),
      alive: id => id !== "sen_dead",
    })
    for (let i = 0; i < 60; i++) {
      await poller.tick({ subscribersOf: feed => [feed.key === "github:o/r2" ? "sen_dead" : "sen_live"] })
      now += MIN
    }
    // 3 feeds x 60 polls would be 180; the cap is 120/h, and the feed whose
    // only subscriber is dead is never polled (it would deliver to nobody).
    expect(poller.stats().lastHourBySource.github).toBeLessThanOrEqual(FALLBACK_POLLS_PER_HOUR)
    const byFeed = poller.stats().lastHourByFeed
    expect(byFeed["github:o/r1"]! + (byFeed["github:o/r2"] ?? 0) + (byFeed["github:o/r3"] ?? 0)).toBe(poller.stats().lastHourBySource.github)
    expect(byFeed["github:o/r2"]).toBeUndefined()
    expect(byFeed["github:o/r1"]).toBeGreaterThan(0)
  })

  it("a rate limit backs the feed off for 15 minutes (`#3079`), a plain failure exponentially", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "degraded" })
    let fail: "rate" | "plain" | undefined = "rate"
    const { poller, calls } = rig({
      feeds,
      snapshot: async () => {
        if (fail === "rate") throw new Error("HTTP 429: API rate limit exceeded")
        if (fail === "plain") throw new Error("boom")
        return { events: [], cursor: "c" }
      },
    })
    await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(calls.snapshots).toHaveLength(1)
    // Retry immediately: deferred, not a new call.
    await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(calls.snapshots).toHaveLength(1)
    now += MIN
    await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(calls.snapshots).toHaveLength(1) // still inside the 15-min backoff

    fail = "plain"
    now += 14 * MIN
    await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(calls.snapshots).toHaveLength(2)
    now += 30_000
    await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(calls.snapshots).toHaveLength(2) // 30 s exponential backoff
    now += 30_000
    fail = undefined
    await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(calls.snapshots).toHaveLength(3)
  })

  it("pollNow goes through the floor and an unknown feed is reported, not thrown", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "degraded" })
    const { poller, calls } = rig({ feeds, snapshot: async () => ({ events: [], cursor: "c" }) })
    expect(await poller.pollNow("github:nope")).toMatchObject({ action: "skipped", reason: "unknown-feed" })
    await poller.pollNow("github:o/r", { subscribersOf: () => ["sen_a"] })
    expect(calls.snapshots).toHaveLength(1)
    // sentinel_poll_now again within the minute: no second snapshot.
    const second = await poller.pollNow("github:o/r", { subscribersOf: () => ["sen_a"] })
    expect(second).toMatchObject({ action: "deferred", reason: "floor" })
    expect(calls.snapshots).toHaveLength(1)
  })

  it("a source with no snapshot adapter is skipped, never simulated", async () => {
    const feeds = feedsOf({ key: "hook:myapp", source: "hook", scope: "myapp", state: "degraded" })
    const calls: RigCalls = { snapshots: [], delivered: [] }
    const poller = createFeedPoller({
      feeds,
      snapshotAdapter: () => undefined,
      deliver: async () => {},
      ...clock,
    })
    const res = await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(res[0]).toMatchObject({ feedKey: "hook:myapp", action: "skipped", reason: "no-adapter" })
    expect(calls.delivered).toHaveLength(0)
  })

  it("a feed without subscribers is never polled", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "degraded", subscribers: [] })
    const { poller, calls } = rig({ feeds })
    const res = await poller.tick({ subscribersOf: () => [] })
    expect(res).toEqual([])
    expect(calls.snapshots).toHaveLength(0)
  })

  it("isDue reflects the gate, the floor and the cap without polling", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "degraded" })
    const { poller } = rig({ feeds, snapshot: async () => ({ events: [], cursor: "c" }) })
    const feed = feeds.get("github:o/r")!
    expect(poller.isDue(feed, ["sen_a"])).toBe(true)
    await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(poller.isDue(feed, ["sen_a"])).toBe(false)
    expect(poller.isDue(feed, [])).toBe(false)
  })

  it("a host gate override serves poll-only watchers on a feed whose push is healthy", async () => {
    const feeds = feedsOf({
      key: "github:o/r",
      source: "github",
      scope: "o/r",
      state: "healthy",
      subscription: { routeKey: "k", hookId: 1, secret: "s", origin: "https://hooks.example.com" },
    })
    const { poller, calls } = rig({ feeds, snapshot: async (_k, cursor) => ({ events: [], cursor: cursor ?? "c" }) })
    const feed = feeds.get("github:o/r")!
    expect(poller.isDue(feed, ["sen_local"], true)).toBe(true)
    await poller.tick({
      subscribersOf: () => ["sen_local"],
      fallbackActive: feed => feedFallbackActive(feed) || true,
    })
    expect(calls.snapshots).toHaveLength(1)
  })

  it("a watcher that parked its own failure never holds the cursor of the others", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "degraded" })
    const poller = createFeedPoller({
      feeds,
      snapshotAdapter: () => ({ snapshotPoll: async (_k, cursor) => ({ events: [evt("e1")], cursor: cursor ? `${cursor}+` : "c1" }) }),
      // sen_a could not deliver and parked the events itself: it resolves normally.
      deliver: async () => undefined,
      ...clock,
    })
    const first = await poller.tick({ subscribersOf: () => ["sen_a", "sen_b"] })
    expect(first[0]).toMatchObject({ action: "polled", delivered: 2 })
    expect(first[0]?.reason).toBeUndefined()
    expect(feeds.get("github:o/r")?.pollCursor).toBe("c1")
  })

  it("holds the cursor for an unparkable failure only a bounded number of ticks", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "degraded" })
    const poller = createFeedPoller({
      feeds,
      snapshotAdapter: () => ({ snapshotPoll: async (_k, cursor) => ({ events: [evt("e1")], cursor: cursor ? `${cursor}+` : "c1" }) }),
      deliver: async () => ({ failed: true }),
      ...clock,
    })
    for (let i = 0; i < FALLBACK_MAX_HELD_TICKS; i++) {
      const res = await poller.tick({ subscribersOf: () => ["sen_a"] })
      expect(res[0]).toMatchObject({ reason: "delivery-failed" })
      expect(feeds.get("github:o/r")?.pollCursor).toBeUndefined()
      now += MIN
    }
    const last = await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(last[0]?.reason).toBeUndefined()
    expect(feeds.get("github:o/r")?.pollCursor).toBe("c1")
  })

  it("a watcher's unparkable failure holds the cursor: the events are re-offered next tick", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "degraded" })
    let fail = true
    const poller = createFeedPoller({
      feeds,
      snapshotAdapter: () => ({ snapshotPoll: async (_k, cursor) => ({ events: [evt("e1")], cursor: cursor ? `${cursor}+` : "c1" }) }),
      deliver: async () => (fail ? { failed: true } : undefined),
      ...clock,
    })
    const first = await poller.tick({ subscribersOf: () => ["sen_a"] })
    expect(first[0]).toMatchObject({ action: "polled", reason: "delivery-failed" })
    // The baseline was NOT persisted: the next poll re-offers the same event.
    expect(feeds.get("github:o/r")?.pollCursor).toBeUndefined()
    now += MIN
    fail = false
    await poller.tick({ subscribersOf: () => ["sen_a"] })
    // The retry re-offered the same event (the cursor had not advanced) and
    // this time the baseline is persisted.
    expect(feeds.get("github:o/r")?.pollCursor).toBe("c1")
  })

  it("a poll whose deliveries fail still counts toward the hourly cap (the snapshot call is spent)", async () => {
    const feeds = feedsOf({ key: "github:o/r", source: "github", scope: "o/r", state: "degraded" })
    const poller = createFeedPoller({
      feeds,
      snapshotAdapter: () => ({ snapshotPoll: async (_k, cursor) => ({ events: [], cursor: cursor ?? "c" }) }),
      deliver: async () => ({ failed: true }),
      ...clock,
    })
    for (let i = 0; i < 10; i++) {
      await poller.tick({ subscribersOf: () => ["sen_a"] })
      now += MIN
    }
    // Ten real gh calls happened: the accounting must show them, whatever the
    // delivery outcome.
    expect(poller.stats().lastHourByFeed["github:o/r"]).toBe(10)
  })
})
