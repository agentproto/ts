import { afterEach, describe, expect, it } from "vitest"

import { wireDeliverySupervision } from "../delivery-supervision-wiring.js"
import { createPushHarness, prMergedPayload, type PushHarness } from "./support/push-harness.js"

let h: PushHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const REPO = "o/r"
const FEED = `github:${REPO}`
const MIN = 60_000

function wire(harness: PushHarness, extra: { enabled?: boolean; sent?: string[]; alertSessionId?: string } = {}) {
  const d = harness.daemon
  return wireDeliverySupervision({
    enabled: extra.enabled ?? true,
    feeds: d.hooks.feeds,
    journal: d.journal,
    resolveProvider: async slug => (slug === "webhook" ? d.provider : null),
    nowMs: () => harness.clock.now(),
    ...(extra.alertSessionId ? { alertSessionId: extra.alertSessionId } : {}),
    sendToSession: (id, text) => void extra.sent?.push(`${id}:${text}`),
  })
}

describe("delivery supervision wiring", () => {
  it("is inert when disabled: no timer, and no GitHub call without an explicit check", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const before = h.github.calls.total
    const w = wire(h, { enabled: false })
    w.start()
    w.stop()
    expect(h.github.calls.total).toBe(before)
    expect(w.health()).toMatchObject({ enabled: false })
    expect(w.feedHealth().map(f => f.feedKey)).toEqual([FEED])
  })

  it("routes the degraded and recovered alerts to the configured session and exposes them in health", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const sent: string[] = []
    const w = wire(h, { sent, alertSessionId: "sess_alert" })
    h.edge.route("hooks.example.com", ["http://unused.invalid"])
    h.edge.fault(0, 502)
    await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, 1))

    for (let i = 0; i < 2; i++) {
      h.clock.advance(MIN)
      await w.supervisor.check(FEED)
    }
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain("sess_alert:[ingress.degraded] github:o/r")

    h.edge.route("hooks.example.com", [h.daemon.baseUrl])
    for (let i = 0; i < 6; i++) {
      h.clock.advance(MIN)
      await w.supervisor.check(FEED)
    }
    expect(sent.map(s => /ingress\.(\w+)/.exec(s)?.[1])).toEqual(["degraded", "recovered"])
    const health = w.health()
    expect(health.recentAlerts.map(a => a.kind)).toEqual(["ingress.degraded", "ingress.recovered"])
    expect(health.feeds[0]).toMatchObject({ feedKey: FEED, state: "healthy" })
    expect(health.feeds[0]?.supervision?.redeliveredLastHour).toBeGreaterThan(0)
  })

  it("without an alert session, alerts stay events only", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const sent: string[] = []
    const w = wire(h, { sent })
    w.supervisor.degradeNow(FEED, "tunnel down")
    expect(sent).toEqual([])
    expect(w.health().recentAlerts).toHaveLength(1)
  })
})
