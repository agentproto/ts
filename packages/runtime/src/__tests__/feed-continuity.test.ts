/**
 * Catch-up after an outage on the shared push harness (AIP-60 feeds, AIP-76):
 * T4 (daemon stopped 30 min), T3 catch-up part (tunnel cut 10 min), T7 (outage
 * longer than the source's retention) and T12 (machine with no public address).
 */

import { afterEach, describe, expect, it } from "vitest"
import {
  createDeliverySupervisor,
  createFeedContinuity,
  type FeedGap,
  type IngressAlert,
  type SentinelEvent,
} from "@agentproto/sentinel"

import { createPushHarness, prMergedPayload, type PushHarness } from "./support/push-harness.js"

let h: PushHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const REPO = "o/r"
const FEED = `github:${REPO}`
const MIN = 60_000

/** A supervisor + continuity pair over the harness' daemon. Building a new one
 *  over the same registry is a daemon restart: memory is lost, the feed file stays. */
function rig(harness: PushHarness, opts: { retentionMs?: number } = {}) {
  const d = harness.daemon
  const alerts: IngressAlert[] = []
  const gaps: FeedGap[] = []
  const replayedBySnapshot: SentinelEvent[] = []
  const state = { address: true, attaches: 0 }
  // The daemon's own provider: it serves the inbound route and the redelivery,
  // so it is the one that knows a redelivered guid is a replay.
  const provider = d.provider
  const adapter = opts.retentionMs === undefined ? provider : { ...provider, retentionMs: opts.retentionMs }
  const hasAddress = () => state.address
  const supervisor = createDeliverySupervisor({
    feeds: d.hooks.feeds,
    adapter: () => adapter,
    journal: d.journal,
    onAlert: a => alerts.push(a),
    nowMs: () => harness.clock.now(),
    hold: feed => !hasAddress() && !!feed.subscription,
  })
  const snapshotEvent = { id: "snap_1", type: "github.pull_request.merged", subject: `github:${REPO}#99`, subjects: [`github:${REPO}#99`] } as unknown as SentinelEvent
  const continuity = createFeedContinuity({
    feeds: d.hooks.feeds,
    supervisor,
    adapter: () => adapter,
    snapshotAdapter: () => ({ snapshotPoll: async () => ({ events: [snapshotEvent], cursor: "snap-cursor" }) }),
    hasAddress,
    resumeAttach: async () => {
      state.attaches++
    },
    deliverReplayed: (_feed, events) => {
      replayedBySnapshot.push(...events)
    },
    notifyGap: (_feed, gap) => {
      gaps.push(gap)
    },
    nowMs: () => harness.clock.now(),
  })
  return { supervisor, continuity, alerts, gaps, replayedBySnapshot, state, feed: () => d.hooks.feeds.get(FEED)! }
}

/** Boot a healthy feed with one earlier delivery already received. */
async function healthyFeed(harness: PushHarness, opts?: { retentionMs?: number }) {
  await harness.subscribe(`github:${REPO}*`)
  const r = rig(harness, opts)
  await harness.github.emit(REPO, "pull_request", prMergedPayload(REPO, 1))
  r.continuity.noteIngress(FEED)
  harness.clock.advance(MIN)
  await r.supervisor.check(FEED)
  expect(r.feed().state).toBe("healthy")
  expect(r.feed().lastHealthyAt).toBeDefined()
  expect(r.feed().lastIngressAt).toBeDefined()
  expect(harness.session.inbox).toHaveLength(1)
  return r
}

describe("feed continuity", () => {
  it("T4 — a daemon stopped 30 min: all 12 events arrive once at restart, as replayed", async () => {
    h = await createPushHarness()
    await healthyFeed(h)

    h.edge.cut() // the daemon is down: GitHub gets no answer
    for (let n = 2; n <= 13; n++) {
      h.clock.advance(2.5 * MIN)
      await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, n))
    }
    expect(h.session.inbox).toHaveLength(1)

    // Restart: fresh memory over the persisted feed record.
    h.edge.restore()
    const after = rig(h)
    h.clock.advance(MIN)
    const results = await after.continuity.evaluate()
    expect(results.map(r => r.action)).toEqual(["unchanged"]) // healthy on paper: nothing to evaluate here

    // The boot path asks for the history since the last healthy moment.
    const res = await after.continuity.catchUp(FEED)
    expect(res).toMatchObject({ action: "caught-up", redelivered: 12 })
    expect(h.session.inbox).toHaveLength(13)
    const flags = h.session.messages.map(m => (m.data as { replayed?: boolean } | undefined)?.replayed === true)
    expect(flags).toEqual([false, ...Array(12).fill(true)])

    // Asking again delivers nothing twice.
    h.clock.advance(MIN)
    expect(await after.supervisor.check(FEED)).toMatchObject({ redelivered: 0 })
    expect(h.session.inbox).toHaveLength(13)
    expect(after.alerts).toHaveLength(0)
  })

  it("T3 (catch-up) — a tunnel cut 10 min: degraded at once, held, then caught up without duplicates", async () => {
    h = await createPushHarness()
    const r = await healthyFeed(h)

    r.state.address = false
    h.edge.cut()
    const results = await r.continuity.evaluate()
    expect(results.map(x => x.action)).toEqual(["degraded"])
    expect(r.feed().state).toBe("degraded")
    expect(r.alerts.map(a => a.kind)).toEqual(["ingress.degraded"])

    for (let n = 2; n <= 4; n++) {
      h.clock.advance(3 * MIN)
      await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, n))
    }
    // While the address is down no listing and no redelivery is wasted on it.
    const listingsBefore = h.github.calls.listings
    expect(await r.supervisor.check(FEED)).toMatchObject({ outcome: "held" })
    expect(h.github.calls.listings).toBe(listingsBefore)

    // The tunnel is back.
    h.edge.restore()
    r.state.address = true
    const back = await r.continuity.evaluate()
    expect(back[0]).toMatchObject({ action: "caught-up", redelivered: 3 })
    expect(r.feed().state).toBe("recovering")
    expect(h.session.inbox).toHaveLength(4)

    // Two evaluations in a row do not catch up twice.
    expect((await r.continuity.evaluate()).map(x => x.action)).toEqual(["unchanged"])

    h.clock.advance(MIN)
    await r.supervisor.check(FEED)
    expect(r.feed().state).toBe("healthy")
    expect(r.alerts.map(a => a.kind)).toEqual(["ingress.degraded", "ingress.recovered"])
    expect(h.session.inbox).toHaveLength(4)
    expect(new Set(h.session.inbox).size).toBe(4)
  })

  it("T7 — an outage longer than the source's retention: snapshot and an explicit gap, nothing invented", async () => {
    h = await createPushHarness()
    const r = await healthyFeed(h, { retentionMs: 10 * MIN })

    h.edge.cut()
    for (let n = 2; n <= 13; n++) {
      h.clock.advance(2.5 * MIN)
      await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, n))
    }
    h.edge.restore()
    h.clock.advance(MIN)

    const res = await r.continuity.catchUp(FEED)
    // Only what the source still holds is asked for again; the rest is a gap.
    expect(res.redelivered).toBeGreaterThan(0)
    expect(res.redelivered).toBeLessThan(12)
    expect(h.session.inbox).toHaveLength(1 + (res.redelivered ?? 0))
    expect(res.gap).toMatchObject({ feedKey: FEED, retentionMs: 10 * MIN, snapshotEvents: 1 })
    expect(r.gaps).toHaveLength(1)
    expect(r.replayedBySnapshot.map(e => e.id)).toEqual(["snap_1"])
    expect(r.replayedBySnapshot[0]!.replayed).toBe(true)
    expect(r.feed().lastGap).toBeDefined()
    expect(r.feed().cursor).toBe("snap-cursor")
  })

  it("T12 — a machine with no public address is poll-only for 24 h, without an alert", async () => {
    h = await createPushHarness()
    const r = rig(h)
    r.state.address = false
    const feeds = h.daemon.hooks.feeds
    feeds.put({ ...feeds.ensure(FEED), subscribers: ["sen_poller"] })

    expect((await r.continuity.evaluate()).map(x => x.action)).toEqual(["poll-only"])
    expect(r.feed().state).toBe("poll-only")
    for (let hour = 0; hour < 24; hour++) {
      h.clock.advance(60 * MIN)
      await r.continuity.evaluate()
      await r.supervisor.tick()
    }
    expect(r.feed().state).toBe("poll-only")
    expect(r.alerts).toHaveLength(0)
    expect(h.github.calls.listings).toBe(0)

    // An address appears: the feed leaves poll-only on its own and attach is resumed.
    r.state.address = true
    await r.continuity.evaluate()
    expect(r.state.attaches).toBe(1)
    expect(r.feed().state).toBe("recovering")
    expect(r.alerts).toHaveLength(0)
  })
})
