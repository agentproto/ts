import { describe, expect, it } from "vitest"

import { createDeliverySupervisor, createIngressAlertRouter, type IngressAlert, type IngressJournalView } from "../delivery-supervisor.js"
import { createFeedRegistry, type FeedRecord, type FeedState } from "../sentinel-feeds.js"
import type { SourceDeliveryRecord, SourceFeedCapabilities } from "../sentinel-providers/types.js"

const MIN = 60_000
const KEY = "github:o/r"

function setup(opts: { state?: FeedState; caps?: SourceFeedCapabilities; journal?: IngressJournalView; lastIngressAt?: () => number | undefined }) {
  let now = Date.UTC(2026, 0, 1)
  const feeds = createFeedRegistry({ persist: false, nowMs: () => now })
  const feed: FeedRecord = { ...feeds.ensure(KEY), state: opts.state ?? "unverified", subscribers: ["sen_1"] }
  feeds.put(feed)
  const alerts: IngressAlert[] = []
  const journal: IngressJournalView = opts.journal ?? { classify: () => ({ class: "seen", entry: { status: 200, origin: "none", cause: "ok" } }) }
  const supervisor = createDeliverySupervisor({
    feeds,
    adapter: () => opts.caps,
    journal,
    onAlert: a => alerts.push(a),
    nowMs: () => now,
    ...(opts.lastIngressAt ? { lastIngressAt: opts.lastIngressAt } : {}),
  })
  return { supervisor, feeds, alerts, advance: (ms: number) => void (now += ms), now: () => now }
}

describe("delivery supervisor", () => {
  it("pages the listing by cursor and stops at the last page", async () => {
    const cursors: (string | undefined)[] = []
    const t = setup({
      caps: {
        async deliveryHealth(_k, cursor) {
          cursors.push(cursor)
          const rec = (id: string): SourceDeliveryRecord => ({ id, at: new Date(Date.UTC(2026, 0, 1)).toISOString(), status: 200 })
          return cursor === undefined ? { deliveries: [rec("a")], nextCursor: "c1" } : cursor === "c1" ? { deliveries: [rec("b")], nextCursor: "c2" } : { deliveries: [rec("c")] }
        },
      },
    })
    const r = await t.supervisor.check(KEY)
    expect(cursors).toEqual([undefined, "c1", "c2"])
    expect(r).toMatchObject({ pages: 3, listed: 3, anomalous: false })
    expect(t.feeds.get(KEY)?.state).toBe("healthy")
  })

  it("never calls a delivery older than the journal absent: unknown with a failing source is still failed, a 2xx one is fine", async () => {
    const t = setup({
      state: "healthy",
      journal: { classify: () => ({ class: "unknown" }) },
      caps: {
        async deliveryHealth() {
          const at = new Date(Date.UTC(2026, 0, 1)).toISOString()
          return { deliveries: [{ id: "ok", at, status: 200 }, { id: "bad", at, status: 502 }] }
        },
      },
    })
    const r = await t.supervisor.check(KEY)
    expect(r).toMatchObject({ anomalous: true, redelivered: 0 })
  })

  it("does not redeliver when the adapter has no redeliver, and gives a delivery up after its attempt bound", async () => {
    const asked: string[][] = []
    const t = setup({
      state: "healthy",
      journal: { classify: () => ({ class: "absent" }) },
      caps: {
        async deliveryHealth() {
          return { deliveries: [{ id: "x", ref: "7", at: new Date(Date.UTC(2026, 0, 1)).toISOString(), status: 502 }] }
        },
        async redeliver(_k, refs) {
          asked.push([...refs])
        },
      },
    })
    for (let i = 0; i < 5; i++) {
      t.advance(MIN)
      await t.supervisor.check(KEY)
    }
    expect(asked).toEqual([["7"], ["7"], ["7"]])
    expect(t.supervisor.status(KEY)?.unrecovered).toBe(1)
  })

  it("pings a suspect feed that has had no recent delivery", async () => {
    let pings = 0
    const t = setup({
      state: "healthy",
      journal: { classify: () => ({ class: "absent" }) },
      caps: {
        async deliveryHealth() {
          return { deliveries: [{ id: "x", at: new Date(Date.UTC(2026, 0, 1) - 10 * MIN).toISOString(), status: 502 }] }
        },
        async ping() {
          pings++
        },
      },
    })
    t.advance(MIN)
    const r = await t.supervisor.check(KEY)
    expect(r).toMatchObject({ state: "suspect", pinged: true })
    expect(pings).toBe(1)
  })

  it("a listing error changes nothing and raises nothing", async () => {
    const t = setup({
      state: "healthy",
      caps: {
        async deliveryHealth() {
          throw new Error("HTTP 403")
        },
      },
    })
    expect(await t.supervisor.check(KEY)).toMatchObject({ outcome: "error" })
    expect(t.feeds.get(KEY)?.state).toBe("healthy")
    expect(t.alerts).toEqual([])
  })

  it("poll-only feeds are skipped and never alert", async () => {
    const t = setup({ state: "poll-only", caps: { expectedCadenceMs: MIN } })
    t.advance(60 * MIN)
    expect(await t.supervisor.check(KEY)).toMatchObject({ outcome: "skipped" })
    t.supervisor.degradeNow(KEY, "tunnel down")
    expect(t.feeds.get(KEY)?.state).toBe("poll-only")
    expect(t.alerts).toEqual([])
  })

  it("a source with no health and no cadence is unverified, never healthy, never alerts", async () => {
    const t = setup({ state: "healthy", caps: {} })
    t.advance(24 * 60 * MIN)
    expect(await t.supervisor.check(KEY)).toMatchObject({ state: "unverified" })
    expect(t.feeds.get(KEY)?.state).toBe("unverified")
    expect(t.alerts).toEqual([])
  })

  it("a declared cadence that goes quiet: suspect, then degraded on the second check, then recovered", async () => {
    let last: number | undefined
    const t = setup({ caps: { expectedCadenceMs: 10 * MIN }, lastIngressAt: () => last })
    last = t.now()
    t.advance(5 * MIN)
    expect(await t.supervisor.check(KEY)).toMatchObject({ state: "healthy" })
    t.advance(10 * MIN)
    expect(await t.supervisor.check(KEY)).toMatchObject({ state: "suspect" })
    t.advance(MIN)
    expect(await t.supervisor.check(KEY)).toMatchObject({ state: "degraded" })
    expect(t.alerts.map(a => a.kind)).toEqual(["ingress.degraded"])
    last = t.now()
    const seen: FeedState[] = []
    for (let i = 0; i < 3; i++) {
      t.advance(MIN)
      seen.push((await t.supervisor.check(KEY)).state!)
    }
    expect(seen).toEqual(["degraded", "recovering", "healthy"])
    expect(t.alerts.map(a => a.kind)).toEqual(["ingress.degraded", "ingress.recovered"])
  })

  it("repeats the degraded notice hourly, not at every check", async () => {
    const t = setup({ state: "healthy", caps: { expectedCadenceMs: MIN }, lastIngressAt: () => 0 })
    for (let i = 0; i < 4; i++) {
      t.advance(MIN)
      await t.supervisor.check(KEY)
    }
    expect(t.alerts).toHaveLength(1)
    t.advance(60 * MIN)
    await t.supervisor.check(KEY)
    expect(t.alerts.map(a => !!a.reminder)).toEqual([false, true])
  })

  it("degradeNow alerts once, with the ownership kind when asked", () => {
    const t = setup({ state: "healthy", caps: {} })
    t.supervisor.degradeNow(KEY, "ownership lost", "ingress.ownership_lost")
    t.supervisor.degradeNow(KEY, "ownership lost", "ingress.ownership_lost")
    expect(t.alerts.map(a => a.kind)).toEqual(["ingress.ownership_lost"])
    expect(t.feeds.get(KEY)?.state).toBe("degraded")
  })

  it("tick checks a healthy feed every 5 minutes and a troubled one every minute", async () => {
    let listings = 0
    const t = setup({
      state: "healthy",
      caps: {
        async deliveryHealth() {
          listings++
          return { deliveries: [] }
        },
      },
    })
    await t.supervisor.tick()
    t.advance(MIN)
    await t.supervisor.tick()
    t.advance(4 * MIN)
    await t.supervisor.tick()
    expect(listings).toBe(2)
  })
})

describe("redelivery accounting and bookkeeping", () => {
  const failing = (n: number): SourceDeliveryRecord[] =>
    Array.from({ length: n }, (_, i) => ({ id: `d${i}`, ref: String(i), at: new Date(Date.UTC(2026, 0, 1)).toISOString(), status: 502 }))

  it("a rejected redeliver call counts nothing and spends no budget", async () => {
    const t = setup({
      state: "healthy",
      journal: { classify: () => ({ class: "absent" }) },
      caps: {
        async deliveryHealth() {
          return { deliveries: failing(3) }
        },
        async redeliver() {
          throw new Error("HTTP 502")
        },
      },
    })
    t.advance(MIN)
    expect(await t.supervisor.check(KEY)).toMatchObject({ redelivered: 0 })
    expect(t.supervisor.status(KEY)?.redeliveredLastHour).toBe(0)
  })

  it("only accepted refs are counted; refused ones are not charged and are eventually given up", async () => {
    const t = setup({
      state: "healthy",
      journal: { classify: () => ({ class: "absent" }) },
      caps: {
        async deliveryHealth() {
          return { deliveries: failing(3) }
        },
        async redeliver() {
          return { failed: ["1", "2"] }
        },
      },
    })
    t.advance(MIN)
    expect(await t.supervisor.check(KEY)).toMatchObject({ redelivered: 1 })
    expect(t.supervisor.status(KEY)?.redeliveredLastHour).toBe(1)
    for (let i = 0; i < 4; i++) {
      t.advance(MIN)
      await t.supervisor.check(KEY)
    }
    // "1" and "2" were refused three times and are given up; "0" was accepted three times.
    expect(t.supervisor.status(KEY)?.unrecovered).toBe(3)
    expect(t.supervisor.status(KEY)?.redeliveredLastHour).toBe(3)
  })

  it("forgets given-up deliveries after an hour", async () => {
    const t = setup({
      state: "healthy",
      journal: { classify: () => ({ class: "absent" }) },
      caps: {
        async deliveryHealth() {
          return { deliveries: failing(1) }
        },
        async redeliver() {},
      },
    })
    for (let i = 0; i < 5; i++) {
      t.advance(MIN)
      await t.supervisor.check(KEY)
    }
    expect(t.supervisor.status(KEY)?.unrecovered).toBe(1)
    t.advance(61 * MIN)
    expect(t.supervisor.status(KEY)?.unrecovered).toBe(0)
  })

  it("silence escalates to degraded without a lastIngressAt hook (anchor survives state changes)", async () => {
    const t = setup({ state: "healthy", caps: { expectedCadenceMs: 5 * MIN } })
    await t.supervisor.check(KEY) // starts watching
    const seen: FeedState[] = []
    for (let i = 0; i < 5; i++) {
      t.advance(3 * MIN)
      seen.push((await t.supervisor.check(KEY)).state!)
    }
    expect(seen).toEqual(["healthy", "suspect", "degraded", "degraded", "degraded"])
    expect(t.alerts.map(a => a.kind)).toEqual(["ingress.degraded"])
  })
})

describe("ingress alert router", () => {
  const alert: IngressAlert = { kind: "ingress.degraded", feedKey: KEY, at: "t", state: "degraded", reason: "r" }

  it("sends to the configured session and publishes the event", async () => {
    const sent: string[] = []
    const events: IngressAlert[] = []
    createIngressAlertRouter({ route: { kind: "session", sessionId: "s1" }, sendToSession: (id, text) => void sent.push(`${id}:${text}`), emit: a => events.push(a) })(alert)
    expect(sent).toEqual(["s1:[ingress.degraded] github:o/r: r"])
    expect(events).toEqual([alert])
  })

  it("an event-only route sends nothing, and a throwing sink never escapes", () => {
    const sent: string[] = []
    createIngressAlertRouter({ route: { kind: "event" }, sendToSession: () => void sent.push("x") })(alert)
    expect(sent).toEqual([])
    expect(() =>
      createIngressAlertRouter({ route: { kind: "session", sessionId: "s" }, sendToSession: () => { throw new Error("down") } })(alert),
    ).not.toThrow()
  })
})
