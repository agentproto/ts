/**
 * Delivery supervision on the shared push harness (AIP-60 feeds, AIP-76):
 * T2 (deliveries part — an incident replayed with a mixed 200/403/502
 * history), T6 (a daemon-internal 500 is redelivered without any alert), and a
 * burst of 300 failures that stays inside the redelivery budget.
 */

import { afterEach, describe, expect, it } from "vitest"
import { createDeliverySupervisor, webhookSentinelProvider, type IngressAlert } from "@agentproto/sentinel"

import { EgressMeter } from "../egress-meter.js"
import { classifyGhArgs } from "../git/buckets.js"
import { createPushHarness, prMergedPayload, type PushHarness } from "./support/push-harness.js"

let h: PushHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const REPO = "o/r"
const FEED = `github:${REPO}`
const MIN = 60_000

/** A supervisor on the harness' daemon whose `gh` calls are charged to a meter, as the real runner does. */
function supervise(harness: PushHarness) {
  const meter = new EgressMeter()
  const alerts: IngressAlert[] = []
  const d = harness.daemon
  const gh = (args: readonly string[], opts?: { input?: string }) => {
    const { command, bucket } = classifyGhArgs(args)
    meter.record({ source: "github", caller: "sentinel:delivery-supervisor", bucket, command, status: "ok" })
    return harness.github.gh(args, opts)
  }
  const provider = webhookSentinelProvider({ gh, hooks: d.hooks, publicUrl: () => ({ url: "https://hooks.example.com", stable: true, source: "env" }) })
  const supervisor = createDeliverySupervisor({
    feeds: d.hooks.feeds,
    adapter: () => provider,
    journal: d.journal,
    onAlert: a => alerts.push(a),
    nowMs: () => harness.clock.now(),
  })
  return { supervisor, alerts, meter, state: () => d.hooks.feeds.get(FEED)?.state }
}

describe("delivery supervision", () => {
  it("T2 — a mixed 200/403/502 history is redelivered once per event, one alert, then recovered", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const { supervisor, alerts, meter, state } = supervise(h)
    // One address, three targets: the daemon and two that answer 403 / 502.
    h.edge.route("hooks.example.com", [h.daemon.baseUrl, "http://unused-a.invalid", "http://unused-b.invalid"])
    h.edge.fault(1, 403)
    h.edge.fault(2, 502)

    for (let n = 1; n <= 9; n++) await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, n))
    expect(h.session.inbox).toHaveLength(3)

    // The edge keeps routing everything to the broken targets for two checks.
    h.edge.setWeights([0, 1, 1])
    h.clock.advance(MIN)
    const first = await supervisor.check(FEED)
    expect(first).toMatchObject({ outcome: "checked", anomalous: true, state: "suspect", redelivered: 6 })
    expect(alerts).toHaveLength(0)

    h.clock.advance(MIN)
    const second = await supervisor.check(FEED)
    expect(second).toMatchObject({ anomalous: true, state: "degraded", redelivered: 6 })
    expect(alerts.map(a => a.kind)).toEqual(["ingress.degraded"])

    // The edge is repaired: the next redelivery reaches the daemon.
    h.edge.fault(1, null)
    h.edge.fault(2, null)
    h.edge.setWeights([1, 0, 0])
    h.clock.advance(MIN)
    await supervisor.check(FEED)
    expect(h.session.inbox).toHaveLength(9)

    const states: (string | undefined)[] = []
    for (let i = 0; i < 3; i++) {
      h.clock.advance(MIN)
      await supervisor.check(FEED)
      states.push(state())
    }
    expect(states).toEqual(["degraded", "recovering", "healthy"])
    expect(alerts.map(a => a.kind)).toEqual(["ingress.degraded", "ingress.recovered"])

    // One delivery per event: nine distinct events, none twice.
    expect(new Set(h.session.inbox).size).toBe(9)
    expect(h.session.inbox).toHaveLength(9)
    // Every listing page and redelivery POST was counted.
    expect(meter.count("github", MIN * 60)).toBe(h.github.calls.listings + h.github.calls.redeliveryPosts)
    expect(supervisor.status(FEED)?.last20.after).toBe(0)
  })

  it("T6 — a daemon-internal 500 is redelivered without suspicion or alert", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}#12`)
    const { supervisor, alerts, state } = supervise(h)

    h.session.failNext(1)
    const failed = await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, 12))
    expect(failed.status_code).toBe(500)
    expect(h.session.inbox).toHaveLength(0)

    h.clock.advance(MIN)
    const result = await supervisor.check(FEED)
    expect(result).toMatchObject({ anomalous: false, redelivered: 1 })
    expect(state()).toBe("healthy")
    expect(h.session.inbox).toHaveLength(1)
    expect(alerts).toHaveLength(0)

    h.clock.advance(MIN)
    expect(await supervisor.check(FEED)).toMatchObject({ anomalous: false, redelivered: 0 })
    expect(h.session.inbox).toHaveLength(1)
    expect(supervisor.status(FEED)?.internalErrorsLastHour).toBe(1)
  })

  it("alerts separately once daemon-internal failures repeat past their own threshold", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const { supervisor, alerts, state } = supervise(h)
    for (let n = 1; n <= 4; n++) {
      h.session.failNext(1)
      await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, n))
    }
    h.clock.advance(MIN)
    await supervisor.check(FEED)
    expect(alerts.map(a => a.kind)).toEqual(["ingress.internal_errors"])
    expect(state()).toBe("healthy")
    expect(h.session.inbox).toHaveLength(4)
  })

  it("a burst of 300 failures stays within 20 redeliveries per check and 100 per hour, all counted", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const { supervisor, meter } = supervise(h)
    h.edge.route("hooks.example.com", ["http://unused.invalid"])
    h.edge.fault(0, 502)
    for (let n = 1; n <= 300; n++) await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, n))

    const posts: number[] = []
    for (let i = 0; i < 6; i++) {
      h.clock.advance(MIN)
      const before = h.github.calls.redeliveryPosts
      await supervisor.check(FEED)
      posts.push(h.github.calls.redeliveryPosts - before)
    }
    expect(posts).toEqual([20, 20, 20, 20, 20, 0])
    const posted = meter.count("github", 3 * 3600_000) - h.github.calls.listings
    expect(posted).toBe(100)
    // 300 rows are at least three pages of 100 per check (redelivery rows add more).
    expect(h.github.calls.listings).toBeGreaterThanOrEqual(6 * 3)
  })
})
