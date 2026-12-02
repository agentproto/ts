/**
 * T10 — a second, generic source on the same feed layer (AIP-60 feeds, AIP-76):
 * a signed webhook emitter with no delivery history. Nothing here is specific
 * to GitHub: the feed registry, the inbound journal and the delivery supervisor
 * only see the capabilities the generic adapter declares.
 */

import { afterEach, describe, expect, it } from "vitest"
import {
  createDeliverySupervisor,
  createFeedContinuity,
  type FeedGap,
  type IngressAlert,
  type SentinelEvent,
} from "@agentproto/sentinel"

import { createPushHarness, type PushHarness } from "./support/push-harness.js"

const MIN = 60_000
const KEY = "hook:orders"

let h: PushHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

function supervise(harness: PushHarness) {
  const d = harness.daemon
  const alerts: IngressAlert[] = []
  const supervisor = createDeliverySupervisor({
    feeds: d.hooks.feeds,
    adapter: () => d.generic,
    journal: d.journal,
    lastIngressAt: feed => d.generic.lastIngressAt(feed),
    onAlert: a => alerts.push(a),
    nowMs: () => harness.clock.now(),
  })
  return { supervisor, alerts }
}

describe("T10 — generic signed webhook as a second source", () => {
  it("requires a valid signature: unsigned and wrongly signed requests reach nobody", async () => {
    h = await createPushHarness()
    await h.subscribeGeneric("orders")

    const unsigned = await h.emitGeneric("orders", { id: "d-1", sign: false })
    const forged = await h.emitGeneric("orders", { id: "d-2", secret: "not-the-secret" })
    expect(unsigned.status).toBe(401)
    expect(forged.status).toBe(401)
    expect(h.session.inbox).toHaveLength(0)

    const ok = await h.emitGeneric("orders", { id: "d-3", type: "order.paid" })
    expect(ok.status).toBe(200)
    expect(h.session.inbox).toHaveLength(1)
    expect(h.session.inbox[0]).toContain("order.paid")
  })

  it("journals every request with its status, and a retry of the same delivery id is delivered once", async () => {
    h = await createPushHarness()
    await h.subscribeGeneric("orders")
    await h.emitGeneric("orders", { id: "d-1", sign: false })
    await h.emitGeneric("orders", { id: "d-2" })
    await h.emitGeneric("orders", { id: "d-2" })

    const entries = h.daemon.journal.list()
    expect(entries.map(e => [e.id, e.status])).toEqual([
      ["d-1", 401],
      ["d-2", 200],
      ["d-2", 200],
    ])
    expect(h.daemon.journal.classify("d-2", h.clock.now())).toMatchObject({ class: "seen" })
    expect(h.session.inbox).toHaveLength(1)
  })

  it("rejects a signed request without a delivery id or an event type", async () => {
    h = await createPushHarness()
    await h.subscribeGeneric("orders")
    const hook = h.genericHook("orders")!
    expect(hook.secret).toHaveLength(64)
    const noId = await h.emitGeneric("orders", { id: "", type: "x" })
    expect(noId.status).toBe(400)
    expect(h.session.inbox).toHaveLength(0)
  })

  it("without a declared cadence the feed is unverified and never healthy", async () => {
    h = await createPushHarness()
    await h.subscribeGeneric("orders")
    const { supervisor, alerts } = supervise(h)

    await h.emitGeneric("orders", { id: "d-1" })
    expect(await supervisor.check(KEY)).toMatchObject({ outcome: "checked", state: "unverified", anomalous: false })
    h.clock.advance(6 * 3_600_000)
    expect(await supervisor.check(KEY)).toMatchObject({ state: "unverified", anomalous: false })
    expect(h.daemon.hooks.feeds.get(KEY)?.state).toBe("unverified")
    expect(alerts).toHaveLength(0)
  })

  it("with a declared cadence, silence goes suspect then degraded, and traffic recovers it", async () => {
    h = await createPushHarness({ genericCadenceMs: 10 * MIN })
    await h.subscribeGeneric("orders")
    const { supervisor, alerts } = supervise(h)

    await h.emitGeneric("orders", { id: "d-1" })
    expect(await supervisor.check(KEY)).toMatchObject({ state: "healthy", anomalous: false })

    h.clock.advance(11 * MIN)
    expect(await supervisor.check(KEY)).toMatchObject({ state: "suspect", anomalous: true })
    expect(alerts).toHaveLength(0)

    h.clock.advance(MIN)
    expect(await supervisor.check(KEY)).toMatchObject({ state: "degraded", anomalous: true })
    expect(alerts.map(a => a.kind)).toEqual(["ingress.degraded"])
    expect(alerts[0]!.feedKey).toBe(KEY)

    await h.emitGeneric("orders", { id: "d-2" })
    expect(await supervisor.check(KEY)).toMatchObject({ state: "degraded", anomalous: false })
    expect(await supervisor.check(KEY)).toMatchObject({ state: "recovering" })
    expect(await supervisor.check(KEY)).toMatchObject({ state: "healthy" })
    expect(alerts.map(a => a.kind)).toEqual(["ingress.degraded", "ingress.recovered"])
  })

  it("fans one delivery out to every sentinel sharing the feed", async () => {
    h = await createPushHarness()
    const a = await h.subscribeGeneric("orders", 0, "sess_a")
    const b = await h.subscribeGeneric("orders", 0, "sess_b")
    expect(h.genericHook("orders")).toBeDefined()

    const res = await h.emitGeneric("orders", { id: "d-1", type: "order.paid" })
    expect(res.status).toBe(200)
    expect(h.session.inbox).toHaveLength(2)
    expect(h.daemon.store.get(a.id)?.eventCount).toBe(1)
    expect(h.daemon.store.get(b.id)?.eventCount).toBe(1)
  })

  it("points the feed at the daemon's current public address, on create and after it changes", async () => {
    h = await createPushHarness()
    const first = await h.subscribeGeneric("orders")
    expect(first.handle.state?.url).toContain("https://hooks.example.com/inbound/sentinel-")

    h.daemon.setAddress("https://hooks2.example.com")
    const moved = await h.daemon.generic.attach(first.handle, { mode: "push" })
    expect(moved.state?.url).toContain("https://hooks2.example.com/inbound/sentinel-")
    expect(moved.state?.hookKey).toBe(first.handle.state?.hookKey)
    expect(h.daemon.hooks.feeds.get("hook:orders")?.subscription?.origin).toBe("https://hooks2.example.com")
  })

  it("reports distinct events, not a sum across sentinels, when a feed fans out", async () => {
    h = await createPushHarness()
    await h.subscribeGeneric("orders", 0, "sess_a")
    await h.subscribeGeneric("orders", 0, "sess_b")
    const res = await h.emitGeneric("orders", { id: "d-1" })
    expect(res.body).toMatchObject({ ok: true, events: 1, sentinels: 2 })
  })

  it("declares no delivery history, redelivery or catch-up: nothing is simulated", async () => {
    h = await createPushHarness()
    const g = h.daemon.generic
    expect(g.deliveryHealth).toBeUndefined()
    expect(g.redeliver).toBeUndefined()
    expect(g.catchUp).toBeUndefined()
    expect(g.snapshotPoll).toBeUndefined()
    expect(g.expectedCadenceMs).toBeUndefined()
  })

  it("a known outage leaves an explicit gap on a source that cannot catch up, and invents nothing", async () => {
    h = await createPushHarness({ genericCadenceMs: 30 * MIN })
    const d = h.daemon
    await h.subscribeGeneric("orders")
    const alerts: IngressAlert[] = []
    const gaps: FeedGap[] = []
    const replayed: SentinelEvent[] = []
    const net = { address: true }
    const supervisor = createDeliverySupervisor({
      feeds: d.hooks.feeds,
      adapter: () => d.generic,
      journal: d.journal,
      lastIngressAt: feed => d.generic.lastIngressAt(feed),
      onAlert: a => alerts.push(a),
      nowMs: () => h!.clock.now(),
      hold: feed => !net.address && !!feed.subscription,
    })
    const continuity = createFeedContinuity({
      feeds: d.hooks.feeds,
      supervisor,
      adapter: () => d.generic,
      hasAddress: () => net.address,
      deliverReplayed: (_f, events) => void replayed.push(...events),
      notifyGap: (_f, gap) => void gaps.push(gap),
      nowMs: () => h!.clock.now(),
    })

    await h.emitGeneric("orders", { id: "d-1" })
    continuity.noteIngress(KEY)
    h.clock.advance(MIN)
    expect(await supervisor.check(KEY)).toMatchObject({ state: "healthy" })
    const inboxBefore = h.session.inbox.length

    // The address goes away: degraded at once, one alert; the emitter's requests go nowhere.
    net.address = false
    h.edge.cut()
    expect((await continuity.evaluate()).map(r => r.action)).toEqual(["degraded"])
    expect(alerts.map(a => a.kind)).toEqual(["ingress.degraded"])
    h.clock.advance(5 * MIN)
    expect((await h.emitGeneric("orders", { id: "d-lost" })).status).toBe(0)

    // The address comes back: the gap is explicit, nothing is replayed or invented.
    net.address = true
    h.edge.restore()
    const [res] = await continuity.evaluate()
    expect(res).toMatchObject({ action: "caught-up", gap: { feedKey: KEY, snapshotEvents: 0 } })
    expect(gaps).toHaveLength(1)
    expect(Date.parse(gaps[0]!.to) - Date.parse(gaps[0]!.from)).toBeGreaterThanOrEqual(5 * MIN)
    expect(d.hooks.feeds.get(KEY)?.lastGap).toMatchObject({ from: gaps[0]!.from, to: gaps[0]!.to })
    expect(replayed).toHaveLength(0)
    expect(h.session.inbox).toHaveLength(inboxBefore)
    expect(d.hooks.feeds.get(KEY)?.state).toBe("recovering")

    // Live traffic resumes and the feed returns to healthy.
    await h.emitGeneric("orders", { id: "d-2" })
    expect(await supervisor.check(KEY)).toMatchObject({ state: "healthy" })
    expect(alerts.map(a => a.kind)).toEqual(["ingress.degraded", "ingress.recovered"])
  })

  it("a feed that never received anything and gets its first address records no gap", async () => {
    h = await createPushHarness({ genericCadenceMs: 30 * MIN })
    const d = h.daemon
    d.setAddress(undefined)
    await h.subscribeGeneric("orders")
    const gaps: FeedGap[] = []
    const net = { address: false }
    const supervisor = createDeliverySupervisor({
      feeds: d.hooks.feeds,
      adapter: () => d.generic,
      journal: d.journal,
      onAlert: () => {},
      nowMs: () => h!.clock.now(),
      hold: feed => !net.address && !!feed.subscription,
    })
    const continuity = createFeedContinuity({
      feeds: d.hooks.feeds,
      supervisor,
      adapter: () => d.generic,
      hasAddress: () => net.address,
      notifyGap: (_f, gap) => void gaps.push(gap),
      nowMs: () => h!.clock.now(),
    })

    expect((await continuity.evaluate()).map(r => r.action)).toEqual(["poll-only"])
    h.clock.advance(10 * MIN)
    net.address = true
    const [res] = await continuity.evaluate()
    expect(res?.gap).toBeUndefined()
    expect(gaps).toHaveLength(0)
    expect(d.hooks.feeds.get(KEY)?.lastGap).toBeUndefined()
  })
})
