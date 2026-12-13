import { afterEach, describe, expect, it } from "vitest"

import { deliverToFeedWatchers, wireDeliverySupervision } from "../messaging/delivery-supervision-wiring.js"
import { createPushHarness, prMergedPayload, type PushHarness } from "./support/push-harness.js"

let h: PushHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const REPO = "o/r"
const FEED = `github:${REPO}`
const MIN = 60_000

function wire(harness: PushHarness, extra: { enabled?: boolean; sent?: string[]; alertSessionId?: string; address?: { up: boolean; problem?: string }; restoring?: { on: boolean }; attaches?: { n: number } } = {}) {
  const d = harness.daemon
  return wireDeliverySupervision({
    config: { enabled: extra.enabled ?? true, ...(extra.alertSessionId ? { alertSessionId: extra.alertSessionId } : {}) },
    feeds: d.hooks.feeds,
    journal: d.journal,
    ...(extra.address ? { hasAddress: () => extra.address!.up, noAddressReason: () => extra.address!.problem } : {}),
    ...(extra.restoring ? { restoring: () => extra.restoring!.on } : {}),
    ...(extra.attaches ? { resumeAttach: async () => void extra.attaches!.n++ } : {}),
    resolveProvider: async slug => (slug === "webhook" ? d.provider : slug === "generic-webhook" ? d.generic : null),
    nowMs: () => harness.clock.now(),
    sendToSession: (id, text) => void extra.sent?.push(`${id}:${text}`),
  })
}

describe("delivery supervision wiring", () => {
  it("supervises a generic hook feed by its declared cadence, without any source call", async () => {
    h = await createPushHarness({ genericCadenceMs: 10 * MIN })
    await h.subscribeGeneric("orders")
    const w = wire(h)
    const before = h.github.calls.total

    await h.emitGeneric("orders", { id: "d-1" })
    expect(await w.supervisor.check("hook:orders")).toMatchObject({ outcome: "checked", state: "healthy" })
    h.clock.advance(11 * MIN)
    expect(await w.supervisor.check("hook:orders")).toMatchObject({ state: "suspect", anomalous: true })
    expect(w.feedHealth().find(f => f.feedKey === "hook:orders")?.state).toBe("suspect")
    expect(h.github.calls.total).toBe(before)
  })

  it("shows a generic hook feed with no declared cadence as unverified", async () => {
    h = await createPushHarness()
    await h.subscribeGeneric("orders")
    const w = wire(h)
    expect(await w.supervisor.check("hook:orders")).toMatchObject({ state: "unverified" })
  })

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

  it("daemon level: enabled starts and stops the tick, and /health exposes ingress", async () => {
    h = await createPushHarness({ supervision: true })
    await h.subscribe(`github:${REPO}*`)
    const w = h.daemon.supervision
    expect(w.isRunning()).toBe(false)
    w.start()
    expect(w.isRunning()).toBe(true)
    const health = (await (await fetch(`${h.daemon.baseUrl}/health`)).json()) as { ingress?: { enabled: boolean; feeds: { feedKey: string; state: string }[] } }
    expect(health.ingress?.enabled).toBe(true)
    expect(health.ingress?.feeds.map(f => f.feedKey)).toEqual([FEED])
    w.stop()
    expect(w.isRunning()).toBe(false)
  })

  it("daemon level: disabled never starts the tick, and /health still reports it as off", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    h.daemon.supervision.start()
    expect(h.daemon.supervision.isRunning()).toBe(false)
    const health = (await (await fetch(`${h.daemon.baseUrl}/health`)).json()) as { ingress?: { enabled: boolean } }
    expect(health.ingress?.enabled).toBe(false)
  })

  it("only a feed with a hook subscription is supervised through the webhook provider", async () => {
    h = await createPushHarness()
    const d = h.daemon
    d.hooks.feeds.ensure("github:p/poller")
    const w = wire(h)
    const before = h.github.calls.total
    expect(await w.supervisor.check("github:p/poller")).toMatchObject({ outcome: "checked", state: "unverified" })
    expect(h.github.calls.total).toBe(before)
  })

  it("reads the daemon config block as the daemon passes it: only enabled === true starts the tick", async () => {
    h = await createPushHarness()
    const d = h.daemon
    const build = (config?: { enabled?: boolean }) =>
      wireDeliverySupervision({ ...(config ? { config } : {}), feeds: d.hooks.feeds, journal: d.journal, resolveProvider: async () => d.provider })
    for (const config of [undefined, {}, { enabled: false }]) {
      const w = build(config)
      w.start()
      expect(w.isRunning()).toBe(false)
    }
    const on = build({ enabled: true })
    on.start()
    expect(on.isRunning()).toBe(true)
    on.supervisor.stop()
    expect(on.isRunning()).toBe(false)
  })

  it("persists lastIngressAt from a verified request's hook key", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const w = wire(h)
    expect(h.daemon.hooks.feeds.get(FEED)?.lastIngressAt).toBeUndefined()
    w.noteIngress(h.hookFor(REPO)!.key)
    expect(h.daemon.hooks.feeds.get(FEED)?.lastIngressAt).toBe(new Date(h.clock.now()).toISOString())
    w.noteIngress("unknown-key") // no feed: ignored
  })

  it("evaluates on a tunnel change: degraded at once, held, then caught up when the address returns", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const address = { up: true }
    const attaches = { n: 0 }
    const w = wire(h, { address, attaches })
    await w.supervisor.check(FEED)
    h.clock.advance(MIN)
    await w.supervisor.check(FEED)
    expect(h.daemon.hooks.feeds.get(FEED)?.state).toBe("healthy")

    address.up = false
    h.edge.cut()
    await w.evaluate()
    expect(h.daemon.hooks.feeds.get(FEED)?.state).toBe("degraded")
    expect(w.health().recentAlerts.map(a => a.kind)).toEqual(["ingress.degraded"])
    h.clock.advance(MIN)
    await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, 1))
    expect(await w.supervisor.check(FEED)).toMatchObject({ outcome: "held" })

    address.up = true
    h.edge.restore()
    await w.evaluate()
    expect(attaches.n).toBe(1)
    expect(h.session.inbox).toHaveLength(1)
    expect(h.daemon.hooks.feeds.get(FEED)?.state).toBe("recovering")
  })

  it("does nothing when disabled", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const w = wire(h, { enabled: false, address: { up: false } })
    expect(await w.evaluate()).toEqual([])
    expect(h.daemon.hooks.feeds.get(FEED)?.state).not.toBe("degraded")
  })

  it("a verified inbound request over HTTP persists lastIngressAt; a forged one does not", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    expect(h.daemon.hooks.feeds.get(FEED)?.lastIngressAt).toBeUndefined()
    const url = `${h.daemon.baseUrl}/inbound/sentinel-${h.hookFor(REPO)!.key}`
    const bad = await fetch(url, { method: "POST", headers: { "x-github-event": "ping", "x-github-delivery": "forged", "x-hub-signature-256": "sha256=00" }, body: "{}" })
    expect(bad.status).toBeGreaterThanOrEqual(400)
    expect(h.daemon.hooks.feeds.get(FEED)?.lastIngressAt).toBeUndefined()
    await h.github.emit(REPO, "pull_request", prMergedPayload(REPO, 1))
    expect(h.daemon.hooks.feeds.get(FEED)?.lastIngressAt).toBe(new Date(h.clock.now()).toISOString())
  })

  it("a boot pass before the autostart tunnel is restored raises no alert; the restore then does not either", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const address = { up: true }
    const w = wire(h, { address })
    await w.supervisor.check(FEED)
    h.clock.advance(MIN)
    await w.supervisor.check(FEED)
    expect(h.daemon.hooks.feeds.get(FEED)?.state).toBe("healthy")

    // Daemon restart: the tunnel is not back yet.
    address.up = false
    expect((await w.evaluate({ boot: true })).map(r => r.action)).toEqual(["waiting"])
    expect(h.daemon.hooks.feeds.get(FEED)?.state).toBe("healthy")
    // restoreOnBoot makes it active again.
    address.up = true
    await w.evaluate()
    expect(w.health().recentAlerts).toEqual([])
    expect(h.daemon.hooks.feeds.get(FEED)?.state).toBe("healthy")
  })

  it("a later evaluation degrades a feed on a machine that really has no address, with the ambiguity as the reason", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const address = { up: false, problem: "several public addresses reach this daemon" }
    const w = wire(h, { address })
    await w.evaluate({ boot: true })
    expect(w.health().recentAlerts).toEqual([])
    await w.evaluate()
    expect(w.health().recentAlerts.map(a => [a.kind, a.reason])).toEqual([["ingress.degraded", "several public addresses reach this daemon"]])
  })

  it("hands recovered events to the sentinels watching the feed's scope and to no other", async () => {
    const delivered: string[] = []
    const runtime = { deliverPushed: async (id: string) => void delivered.push(id) }
    const sentinels = [
      { id: "pr", spec: { match: [{ subject: "github:o/r#12" }] } },
      { id: "repo", spec: { match: [{ subject: "github:o/r*" }] } },
      { id: "other", spec: { match: [{ subject: "github:o/r2#1" }] } },
      { id: "elsewhere", spec: { match: [{ subject: "github:x/y*" }] } },
    ]
    await deliverToFeedWatchers(sentinels, runtime, { key: FEED } as never, [{ id: "e", replayed: true } as never])
    expect(delivered).toEqual(["pr", "repo"])
  })

  it("a slow tunnel restore: evaluations at 60 s and on tunnel changes raise no alert, a real loss afterwards does", async () => {
    h = await createPushHarness()
    await h.subscribe(`github:${REPO}*`)
    const address = { up: true }
    const restoring = { on: false }
    const w = wire(h, { address, restoring })
    await w.supervisor.check(FEED)
    h.clock.advance(MIN)
    await w.supervisor.check(FEED)

    // Restart: the autostart tunnel is still starting after a minute.
    address.up = false
    restoring.on = true
    await w.evaluate({ boot: true })
    h.clock.advance(MIN)
    await w.evaluate() // the 60 s grace pass
    await w.evaluate() // a tunnel change while still restoring
    expect(w.health().recentAlerts).toEqual([])
    expect(h.daemon.hooks.feeds.get(FEED)?.state).toBe("healthy")

    // The tunnel comes up, then truly drops: now it is a loss.
    address.up = true
    restoring.on = false
    await w.evaluate()
    address.up = false
    await w.evaluate()
    expect(w.health().recentAlerts.map(a => a.kind)).toEqual(["ingress.degraded"])
  })
})
