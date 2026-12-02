/**
 * Ownership of the push entry and of the hook (AIP-73 tunnels, AIP-60 feeds):
 *
 *  T2 (detection)  three targets behind one address: conflict at boot and while
 *                  running, hooks never repointed.
 *  T9              hook deleted / repointed / held by another daemon.
 *  plus            a fake `connectors()` with two entries is a certain conflict,
 *                  the probe endpoint answers 429 beyond its rate, and a change
 *                  of the designated address repoints the hook without restart.
 *
 * Everything runs through the push harness (fake GitHub, fake edge, the real
 * daemon HTTP server); nothing leaves the machine.
 */

import { describe, expect, it, vi } from "vitest"
import { webhookSentinelProvider } from "@agentproto/sentinel"

import { bindIngressRefresh, createIngressGuard, createProbeResponder } from "../ingress-guard.js"
import { createPushHarness } from "./support/push-harness.js"

const REPO = "o/r"
const SHARED = "hooks.example.com"
const hookUrl = (h: Awaited<ReturnType<typeof createPushHarness>>): string | undefined => h.github.hooks(REPO)[0]?.config.url
const origin = (url: string | undefined): string | undefined => (url ? new URL(url).origin : undefined)

/** A hook set up the way a daemon without the guard (or an older one) left it. */
async function seedLegacyHook(h: Awaited<ReturnType<typeof createPushHarness>>, daemonIdx: number, at: string) {
  const d = h.daemons[daemonIdx]!
  const legacy = webhookSentinelProvider({
    gh: h.github.gh,
    hooks: d.hooks,
    publicUrl: () => ({ url: at, stable: true, source: "env" }),
    ingress: () => undefined,
  })
  const handle = await legacy.create(
    {
      match: [{ subject: `github:${REPO}*` }],
      until: { kind: "never" },
      target: { kind: "session", sessionId: "sess_1", urgency: "next-turn" },
      provider: "webhook",
    } as never,
    { mode: "push" } as never,
  )
  return handle
}

describe("T2 (detection): several targets behind one address", () => {
  it("is detected at boot: not proven, not ready, a pre-existing hook is not repointed", async () => {
    const h = await createPushHarness({ daemons: 3, ingress: true })
    const d = h.daemon
    const handle = await seedLegacyHook(h, 0, "https://old.example.com")
    expect(origin(hookUrl(h))).toBe("https://old.example.com")

    const verdict = await d.guard.refresh()
    expect(verdict.state).toBe("conflict")
    expect(verdict.reason).toMatch(/another daemon/)
    expect(d.guard.counters().foreign).toBeGreaterThan(0)

    // Boot order: no proof, no attach — the hook stays where it was.
    await d.provider.attach(handle, { mode: "push" } as never)
    expect(origin(hookUrl(h))).toBe("https://old.example.com")
    expect(await d.provider.repointAll()).toEqual([])

    const readiness = await d.provider.readiness!()
    expect(readiness.ready).toBe(false)
    expect(readiness.reason).toMatch(/not proven/)
    await expect(h.subscribe(`github:${REPO}#1`)).rejects.toThrow(/not proven/)
  })

  it("is detected while running: a second target appears behind a proven address", async () => {
    const h = await createPushHarness({ daemons: 3, ingress: true })
    const d = h.daemon
    h.edge.route(SHARED, [d.baseUrl]) // alone at boot
    expect((await d.guard.refresh()).state).toBe("proven")
    await h.subscribe(`github:${REPO}#1`)
    expect(origin(hookUrl(h))).toBe(`https://${SHARED}`)

    // Somebody else's connector registers on the same hostname.
    h.edge.route(SHARED, [d.baseUrl, h.daemons[1]!.baseUrl, h.daemons[2]!.baseUrl])
    h.github.setHookUrl(REPO, "https://old.example.com/inbound/sentinel-x") // drifted while we were not looking
    expect((await d.guard.refresh()).state).toBe("conflict")

    expect(await d.provider.repointAll()).toEqual([])
    expect(hookUrl(h)).toBe("https://old.example.com/inbound/sentinel-x")
  })

  it("a lost probe does not unprove a proven address, but a foreign answer does", async () => {
    const h = await createPushHarness({ daemons: 2, ingress: true })
    const d = h.daemon
    h.edge.route(SHARED, [d.baseUrl])
    await d.guard.refresh()
    h.edge.cut()
    expect((await d.guard.refresh()).state).toBe("proven")
    h.edge.restore()
    h.edge.route(SHARED, [h.daemons[1]!.baseUrl])
    expect((await d.guard.refresh()).state).toBe("conflict")
  })
})

describe("certain conflict from connectors()", () => {
  it("two connectors = conflict without a single probe, one = no conflict", async () => {
    const h = await createPushHarness({ ingress: true })
    const d = h.daemon
    d.connectors = [{ id: "a", originIp: "198.51.100.1" }, { id: "b", originIp: "203.0.113.9" }]
    const verdict = await d.guard.refresh()
    expect(verdict.state).toBe("conflict")
    expect(verdict.reason).toMatch(/2 connectors/)
    expect(h.edge.hits.reduce((a, b) => a + b, 0)).toBe(0) // certain proof: no probe needed

    d.connectors = [{ id: "a" }]
    expect((await d.guard.refresh()).state).toBe("conflict") // the provider is asked again only after its interval
    h.clock.advance(300_000)
    expect((await d.guard.refresh()).state).toBe("proven")
  })
})

describe("probe endpoint", () => {
  it("answers only a signature, and 429 beyond its rate (until the window passes)", async () => {
    const h = await createPushHarness({ probeLimits: { perClientPerMinute: 3, globalPerMinute: 100 } })
    const d = h.daemon
    const get = (n: string) => fetch(d.probeUrl(n))

    const ok = await get("nonce-aaaaaaaa")
    expect(ok.status).toBe(200)
    expect(Object.keys((await ok.json()) as object)).toEqual(["sig"])
    expect((await get("nonce-bbbbbbbb")).status).toBe(200)
    expect((await get("nonce-cccccccc")).status).toBe(200)
    const limited = await get("nonce-dddddddd")
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0)

    h.clock.advance(61_000)
    expect((await get("nonce-eeeeeeee")).status).toBe(200)
  })

  it("is limited globally too, and refuses a missing or malformed nonce", async () => {
    const h = await createPushHarness({ probeLimits: { perClientPerMinute: 100, globalPerMinute: 2 } })
    const d = h.daemon
    expect((await fetch(d.probeUrl("x"))).status).toBe(400) // malformed nonce
    expect((await fetch(`${d.baseUrl}/.well-known/agentproto/ingress-probe`)).status).toBe(400)
    expect((await fetch(d.probeUrl("nonce-ffffffff"))).status).toBe(429)
  })
})

describe("address change", () => {
  it("repoints the hook to the new designated address without a restart", async () => {
    const h = await createPushHarness({ ingress: true, hostnames: ["a.example.com"] })
    const d = h.daemon
    h.edge.route("b.example.com", [d.baseUrl])
    await d.guard.refresh()
    await h.subscribe(`github:${REPO}#1`)
    expect(origin(hookUrl(h))).toBe("https://a.example.com")
    const hookId = h.github.hooks(REPO)[0]!.id

    d.setAddress("https://b.example.com")
    expect(d.guard.status().origin).toBe("https://a.example.com")
    await d.guard.refresh()
    await vi.waitFor(() => expect(h.hookFor(REPO)!.origin).toBe("https://b.example.com"))
    expect(origin(hookUrl(h))).toBe("https://b.example.com")

    expect(h.github.hooks(REPO)).toHaveLength(1)
    expect(h.github.hooks(REPO)[0]!.id).toBe(hookId) // patched in place, same hook
    expect(h.hookFor(REPO)!.origin).toBe("https://b.example.com")
  })

  it("never points the hook at an address that is not proven", async () => {
    const h = await createPushHarness({ ingress: true, hostnames: ["a.example.com"] })
    const d = h.daemon
    await d.guard.refresh()
    await h.subscribe(`github:${REPO}#1`)

    d.setAddress("https://no-route.example.com") // the edge does not know it
    expect((await d.guard.refresh()).state).toBe("unproven")
    expect(await d.provider.repointAll()).toEqual([])
    expect(origin(hookUrl(h))).toBe("https://a.example.com")
  })
})

describe("T9: the hook is deleted, repointed, or held by another daemon", () => {
  it("deleted: recreated at our proven address, still ours", async () => {
    const h = await createPushHarness({ ingress: true })
    const d = h.daemon
    await d.guard.refresh()
    await h.subscribe(`github:${REPO}#1`)
    h.github.deleteHook(REPO)

    const [result] = await d.provider.repointAll()
    expect(result?.outcome).toBe("ok")
    expect(h.github.hooks(REPO)).toHaveLength(1)
    expect(origin(hookUrl(h))).toBe(`https://${SHARED}`)
    expect(d.hooks.feeds.get(`github:${REPO}`)!.ingressOwner).toBe(d.identity.instanceId)
  })

  it("repointed to an address nobody serves any more: taken back", async () => {
    const h = await createPushHarness({ ingress: true })
    const d = h.daemon
    await d.guard.refresh()
    await h.subscribe(`github:${REPO}#1`)
    h.github.setHookUrl(REPO, "https://gone.example.com/inbound/sentinel-zz")

    const [result] = await d.provider.repointAll()
    expect(result?.outcome).toBe("ok")
    expect(origin(hookUrl(h))).toBe(`https://${SHARED}`)
  })

  it("held by another daemon: left alone by both, the conflict is signalled, nobody repoints the other", async () => {
    const h = await createPushHarness({ daemons: 2, ingress: true, hostnames: ["a.example.com", "b.example.com"] })
    const [a, b] = h.daemons as [typeof h.daemon, typeof h.daemon]
    await a.guard.refresh()
    await b.guard.refresh()
    await h.subscribe(`github:${REPO}#1`, 0)
    const url = hookUrl(h)
    expect(origin(url)).toBe("https://a.example.com")

    // The registry of `a` is restored on `b` (same hook, owner still `a`).
    b.hooks.feeds.put(structuredClone(a.hooks.feeds.get(`github:${REPO}`)!))

    const stateBefore = b.hooks.feeds.get(`github:${REPO}`)!.state
    const [onB] = await b.provider.repointAll()
    expect(onB?.outcome).toBe("conflict")
    expect(onB?.detail).toMatch(/another live ingress/)
    expect(hookUrl(h)).toBe(url)
    const feed = b.hooks.feeds.get(`github:${REPO}`)!
    expect(feed.state).toBe(stateBefore) // the conflict is `ingressConflict`; the health state is not ours to write
    expect(feed.ingressOwner).toBe(a.identity.instanceId)
    expect(feed.ingressConflict).toBeTruthy()

    const [onA] = await a.provider.repointAll()
    expect(onA?.outcome).toBe("ok")
    expect(hookUrl(h)).toBe(url)
  })

  it("an owner restored after its conflict clears: repaired, owner and state reset", async () => {
    const h = await createPushHarness({ daemons: 2, ingress: true, hostnames: ["a.example.com", "b.example.com"] })
    const [a, b] = h.daemons as [typeof h.daemon, typeof h.daemon]
    await a.guard.refresh()
    await b.guard.refresh()
    await h.subscribe(`github:${REPO}#1`, 0)
    b.hooks.feeds.put(structuredClone(a.hooks.feeds.get(`github:${REPO}`)!))
    await b.provider.repointAll() // conflict

    h.edge.route("a.example.com", []) // `a` is gone
    const [after] = await b.provider.repointAll()
    expect(after?.outcome).toBe("repointed")
    expect(origin(hookUrl(h))).toBe("https://b.example.com")
    const feed = b.hooks.feeds.get(`github:${REPO}`)!
    expect(feed.ingressOwner).toBe(b.identity.instanceId)
    expect(feed.ingressConflict).toBeUndefined()
    expect(feed.state).toBe(b.hooks.feeds.get(`github:${REPO}`)!.state)
    expect(feed.state).not.toBe("degraded")
  })
})

describe("guard cost and refresh triggers", () => {
  function selfGuard(connectors: () => Promise<undefined>, clock: { t: number }) {
    const identity = { instanceId: "ing_test", probeKey: "k" }
    const responder = createProbeResponder({ identity, limits: { perClientPerMinute: 1000, globalPerMinute: 1000 }, now: () => clock.t })
    return createIngressGuard({
      identity,
      designated: () => ({ origin: "https://hooks.example.com" }),
      probe: async url => {
        const r = responder.handle("c", new URL(url).searchParams.get("nonce"))
        return { status: r.status, body: JSON.stringify(r.body) }
      },
      connectors,
      now: () => clock.t,
    })
  }

  it("asks the provider's connectors() on the burst, then only every few minutes once proven", async () => {
    const clock = { t: 0 }
    let calls = 0
    const guard = selfGuard(async () => void calls++ as undefined, clock)
    expect((await guard.refresh()).state).toBe("proven")
    expect(calls).toBe(1)
    for (let i = 0; i < 15; i++) {
      clock.t += 20_000 // the 20 s timer
      await guard.refresh()
    }
    expect(calls).toBe(2) // 5 minutes of ticks = one more call, not fifteen
  })

  it("an address that never proves does not hammer connectors() either, and a conflict it found stands between asks", async () => {
    const clock = { t: 0 }
    let calls = 0
    let list = [{ id: "a" }, { id: "b" }]
    const identity = { instanceId: "ing_test", probeKey: "k" }
    const guard = createIngressGuard({
      identity,
      designated: () => ({ origin: "https://hooks.example.com" }),
      probe: async () => {
        throw new Error("unreachable") // never proves
      },
      connectors: async () => (calls++, list),
      now: () => clock.t,
    })
    expect((await guard.refresh()).state).toBe("conflict")
    for (let i = 0; i < 14; i++) {
      clock.t += 20_000
      expect((await guard.refresh()).state).toBe("conflict") // still standing, no call
    }
    expect(calls).toBe(1)

    list = [{ id: "a" }]
    clock.t += 300_000
    expect((await guard.refresh()).state).toBe("unproven") // asked again, conflict gone, probes still fail
    expect(calls).toBe(2)
    for (let i = 0; i < 10; i++) {
      clock.t += 20_000
      await guard.refresh()
    }
    expect(calls).toBe(2) // 200 s of unproven ticks: no further call
  })

  it("a failed connectors() ask keeps the standing conflict: no proof by probes, no hook re-attached", async () => {
    const h = await createPushHarness({ ingress: true })
    const d = h.daemon
    const handle = await seedLegacyHook(h, 0, "https://old.example.com")
    d.connectors = [{ id: "a" }, { id: "b" }]
    expect((await d.guard.refresh()).state).toBe("conflict")

    // The provider API now fails when asked again; the edge itself answers our probes.
    const failing = createIngressGuard({
      identity: d.identity,
      designated: () => ({ origin: d.address! }),
      probe: async url => {
        const r = await h.edge.forward(url, { method: "GET" })
        return { status: r.status, body: JSON.stringify(r.body) }
      },
      connectors: (() => {
        let n = 0
        return async () => {
          if (n++ === 0) return [{ id: "a" }, { id: "b" }]
          throw new Error("429 rate limited")
        }
      })(),
    })
    expect((await failing.refresh()).state).toBe("conflict")
    h.clock.advance(300_000) // due again; the ask throws
    expect((await failing.refresh()).state).toBe("conflict")
    expect(failing.status().reason).toMatch(/2 connectors/)

    // Gated provider on that guard: nothing is attached or repointed.
    const gated = webhookSentinelProvider({
      gh: h.github.gh,
      hooks: d.hooks,
      publicUrl: () => ({ url: d.address!, stable: true, source: "env" }),
      ingress: () => failing,
    })
    await gated.attach(handle, { mode: "push" } as never)
    expect(await gated.repointAll()).toEqual([])
    expect(origin(hookUrl(h))).toBe("https://old.example.com")
  })

  it("`config_set ingress.*` and tunnel changes re-check the address (debounced); other keys do not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      let tunnelListener: (() => void) | undefined
      let configHandler: ((ev: { keys: string[] }) => void) | undefined
      const refresh = vi.fn(async () => {})
      const off = bindIngressRefresh({
        tunnels: { onChange: l => ((tunnelListener = l), () => (tunnelListener = undefined)) },
        events: { on: (_t, h) => ((configHandler = h), () => (configHandler = undefined)) },
        refresh,
        debounceMs: 500,
      })
      configHandler!({ keys: ["defaults.apps.exposeProvider"] })
      await vi.advanceTimersByTimeAsync(1000)
      expect(refresh).not.toHaveBeenCalled()

      configHandler!({ keys: ["ingress.publicUrl"] })
      tunnelListener!()
      configHandler!({ keys: ["ingress.publicUrl"] })
      await vi.advanceTimersByTimeAsync(1000)
      expect(refresh).toHaveBeenCalledTimes(1)

      off()
      expect(configHandler).toBeUndefined()
      expect(tunnelListener).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})
