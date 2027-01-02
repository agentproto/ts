import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTunnelServer, type E2eFrameSink, type FrameSink } from "@agentproto/acp/tunnel"
import { generateIdentity, type DaemonIdentity } from "@agentproto/secrets/identity"
import { parseOfferUrl, deriveOfferTokens, deriveEpochTokens, currentEpoch } from "@agentproto/secrets/pairing"
import {
  createPairingRegistry,
  type PairingChannelContext,
  type PairingChannelHandle,
  type PairingHostRegistry,
} from "../index.js"
import { FakeRendezvous, pairViaOffer, reconnect } from "./fixtures.js"

describe("pairing registry over an in-memory rendezvous", () => {
  let tmp: string
  let identity: DaemonIdentity
  const registries: PairingHostRegistry[] = []
  const served: PairingChannelContext[] = []

  const make = (rv: FakeRendezvous, manageHostGrants = false): PairingHostRegistry => {
    const registry = createPairingRegistry({
      loadIdentity: async () => identity,
      pairingsPath: join(tmp, "pairings.json"),
      defaultRendezvousUrl: "ws://broker.invalid/v1",
      dial: rv.dial,
      serve: (sink: E2eFrameSink, ctx): PairingChannelHandle => {
        served.push(ctx)
        const server = createTunnelServer({ sink, authorize: () => null, label: "test-host", pty: false })
        return { close: () => server.close() }
      },
      handshakeTimeoutMs: 5_000,
      reconnectMinMs: 20,
      reconnectMaxMs: 100,
      ...(manageHostGrants ? { manageHostGrants } : {}),
    })
    registries.push(registry)
    return registry
  }

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "pairing-host-"))
    identity = await generateIdentity()
    served.length = 0
  })
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.shutdown().catch(() => {})
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  })

  it("offer -> accept reaches serve as PENDING, then confirm persists it", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv)
    const offer = await registry.createOffer({ ttlMs: 60_000 })
    const { client } = await pairViaOffer(rv, offer.url, "phone")

    const hello = await client.ready()
    expect(hello.label).toBe("test-host")
    expect(served).toHaveLength(1)
    expect(served[0]).toMatchObject({ mode: "offer", name: "phone", pending: true })
    // serve learns the DAEMON's fingerprint (not the client's) to build its public base.
    expect(served[0]!.daemonFingerprint).toBe(offer.fingerprint)
    expect(served[0]!.daemonFingerprint).not.toBe(served[0]!.fingerprint)

    // Pending: in memory only, not listed, not in pairings.json.
    const pending = await registry.listPending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ name: "phone", code: pending[0]!.fingerprint.slice(0, 8) })
    expect(await registry.list()).toEqual([])
    expect(registry.isOnline(pending[0]!.fingerprint)).toBe(false)

    expect(await registry.confirmPending(pending[0]!.code)).toMatchObject({ ok: true })
    expect(await registry.listPending()).toEqual([])
    const listed = await registry.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]?.name).toBe("phone")
    expect(listed[0]?.local).toBeUndefined()
    const file = JSON.parse(await readFile(join(tmp, "pairings.json"), "utf8"))
    expect(file.v).toBe(2)
    expect(file.pairings).toHaveLength(1)
    expect(file.localDevices).toBeUndefined()
    await client.close()
  })

  it("re-parks offline devices at the minimum delay after repeated idle timeouts", async () => {
    const rv = new FakeRendezvous()
    const first = make(rv)
    const offer = await first.createOffer()
    const { client, pairRoot } = await pairViaOffer(rv, offer.url, "phone")
    await client.ready()
    const [pending] = await first.listPending()
    await first.confirmPending(pending!.id)
    await client.close()
    await vi.waitFor(() => expect(rv.dialedUrls.length).toBeGreaterThanOrEqual(3))
    await first.shutdown()

    const broker = new FakeRendezvous()
    const second = createPairingRegistry({
      loadIdentity: async () => identity,
      pairingsPath: join(tmp, "pairings.json"),
      dial: broker.dial,
      serve: () => { throw new Error("no device connected") },
      handshakeTimeoutMs: 20,
      reconnectMinMs: 200,
      reconnectMaxMs: 1_000,
    })
    await second.startAutoconnect()
    const random = vi.spyOn(Math, "random").mockReturnValue(0)
    try {
      const { route: currentRoute } = await deriveEpochTokens(pairRoot, currentEpoch())
      const dials = () => broker.dialedUrls.filter(url => new URL(url).searchParams.get("t") === currentRoute).length
      await vi.waitFor(() => expect(dials()).toBe(2), { interval: 2 })
      // A 20 ms park plus minimum jittered backoff takes 120 ms.
      // Doubling the idle backoff would instead take 220 ms.
      await vi.waitFor(() => expect(dials()).toBeGreaterThanOrEqual(3), { interval: 2, timeout: 175 })
    } finally {
      random.mockRestore()
      await second.shutdown()
    }
  })

  it("reads host grants from disk without returning their folders in pairing lists", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv, true)
    const offer = await registry.createOffer({ scope: "host" })
    const { client } = await pairViaOffer(rv, offer.url, "controller")
    await client.ready()
    const [pending] = await registry.listPending()
    await registry.confirmPending(pending!.id)
    const path = join(tmp, "pairings.json")
    const file = JSON.parse(await readFile(path, "utf8"))
    const fingerprint = pending!.fingerprint
    expect(await registry.readHostGrant(fingerprint)).toBeUndefined()
    const grant = { v: 1, actions: ["start"], folders: [tmp], confinement: "start-only" }
    file.pairings[0].hostGrant = grant
    await writeFile(path, JSON.stringify(file))
    expect(await registry.readHostGrant(fingerprint)).toEqual(grant)
    expect(await registry.rename(fingerprint, "renamed")).toBe(true)
    expect(await registry.readHostGrant(fingerprint)).toEqual(grant)
    expect((await registry.list())[0]?.hostGrant).toBeUndefined()
    await client.close()
    await registry.shutdown()
    const restarted = make(new FakeRendezvous(), true)
    expect(await restarted.readHostGrant(fingerprint)).toEqual(grant)
    await writeFile(path, "{")
    await expect(restarted.readHostGrant(fingerprint)).rejects.toThrow()
  })

  it("retains the grant boundary after the stored grant is cleared and the registry restarts", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv, true)
    const offer = await registry.createOffer({ scope: "host" })
    const { client } = await pairViaOffer(rv, offer.url, "controller")
    await client.ready()
    const [pending] = await registry.listPending()
    await registry.confirmPending(pending!.id)
    const path = join(tmp, "pairings.json")
    const fingerprint = pending!.fingerprint
    const file = JSON.parse(await readFile(path, "utf8"))
    const grant = { v: 1, actions: ["start"], folders: [tmp], confinement: "start-only" }
    file.pairings[0].hostGrant = grant
    await writeFile(path, JSON.stringify(file))
    expect(await registry.readHostGrant(fingerprint)).toEqual(grant)
    await client.close()
    await registry.shutdown()

    const cleared = JSON.parse(await readFile(path, "utf8"))
    delete cleared.pairings[0].hostGrant
    await writeFile(path, JSON.stringify(cleared))
    const restarted = make(new FakeRendezvous(), true)
    expect(await restarted.readHostGrant(fingerprint)).toBeNull()
  })

  it("closes a revoked host channel even when the store cannot be rewritten", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv, true)
    const offer = await registry.createOffer({ scope: "host" })
    const { client, pairRoot, daemon } = await pairViaOffer(rv, offer.url, "controller")
    await client.ready()
    const [pending] = await registry.listPending()
    await registry.confirmPending(pending!.id)
    await client.close()
    const again = await reconnect(rv, pairRoot, daemon, "controller")
    await again.ready()
    const path = join(tmp, "pairings.json")
    await vi.waitFor(() => expect(registry.isOnline(pending!.fingerprint)).toBe(true))
    await writeFile(path, "{")
    await expect(registry.revoke(pending!.fingerprint)).rejects.toThrow()
    await vi.waitFor(() => expect(registry.isOnline(pending!.fingerprint)).toBe(false))
    expect(await readFile(path, "utf8")).toBe("{")
  })

  it("a paired device reconnects after a host restart", async () => {
    const rv = new FakeRendezvous()
    const first = make(rv)
    const offer = await first.createOffer({ ttlMs: 60_000 })
    const { client, pairRoot, daemon } = await pairViaOffer(rv, offer.url, "phone")
    await client.ready()
    const [pending] = await first.listPending()
    expect(await first.confirmPending(pending!.id)).toMatchObject({ ok: true })
    await client.close()
    const [fingerprint] = (await first.list()).map(p => p.fingerprint)
    await first.shutdown()

    // "Restart": a fresh registry over the same pairings.json.
    const second = make(rv)
    await second.startAutoconnect()
    const client2 = await reconnect(rv, pairRoot, daemon, "phone")
    expect((await client2.ready()).label).toBe("test-host")
    expect(served.at(-1)).toMatchObject({ mode: "reconnect", fingerprint, daemonFingerprint: offer.fingerprint })
    expect(second.isOnline(fingerprint as string)).toBe(true)
    await client2.close()
    // Let the loop re-park before afterEach shuts down (see the abort-vs-dial
    // window in runLoop: a shutdown landing between dial and handshake waits
    // out handshakeTimeoutMs).
    await new Promise(r => setTimeout(r, 100))
  })
})


describe("pairing registry — post-handshake diagnostics (BOOTSTRAP P4 item 2)", () => {
  let tmp: string
  let identity: DaemonIdentity
  const registries: PairingHostRegistry[] = []

  const make = (rv: FakeRendezvous, log?: (line: string) => void): PairingHostRegistry => {
    const registry = createPairingRegistry({
      loadIdentity: async () => identity,
      pairingsPath: join(tmp, "pairings.json"),
      defaultRendezvousUrl: "ws://broker.invalid/v1",
      dial: rv.dial,
      serve: (sink: E2eFrameSink): PairingChannelHandle => {
        const server = createTunnelServer({ sink, authorize: () => null, label: "test-host", pty: false })
        return { close: () => server.close() }
      },
      handshakeTimeoutMs: 5_000,
      reconnectMinMs: 20,
      reconnectMaxMs: 100,
      ...(log ? { log } : {}),
    })
    registries.push(registry)
    return registry
  }

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "pairing-host-p4-"))
    identity = await generateIdentity()
  })
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.shutdown().catch(() => {})
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  })

  /** Dial the loop for `route` and speak garbage instead of a proper
   *  pair/v2 hello — the daemon-side handshake must reject, and the failure
   *  must be LOGGED (naming the step), not swallowed like before. */
  async function dialGarbageClient(rv: FakeRendezvous, offerUrl: string): Promise<void> {
    const parsed = await parseOfferUrl(offerUrl)
    const tokens = await deriveOfferTokens(parsed.secret)
    const raw = await rv.dialClient(tokens.route)
    raw.send({ t: "garbage" } as unknown as Parameters<FrameSink["send"]>[0])
  }

  it("logs a handshake failure naming the step, and rate-limits repeats", async () => {
    const rv = new FakeRendezvous()
    const logs: string[] = []
    const registry = make(rv, line => logs.push(line))
    const created = await registry.createOffer({ ttlMs: 60_000 })

    await dialGarbageClient(rv, created.url)
    await vi.waitFor(() => {
      expect(logs.some(l => l.includes("handshake for offer:") && l.includes("expected an e2e_handshake frame"))).toBe(true)
    })

    // A second failure on the SAME loop key (same offer route — the loop
    // re-parks after its backoff) within the log gate's window is suppressed.
    await vi.waitFor(async () => {
      await dialGarbageClient(rv, created.url)
    })
    await new Promise(r => setTimeout(r, 150))
    expect(logs.filter(l => l.includes("handshake for offer:"))).toHaveLength(1)
  })

  it("the post-reply remote close reason reaches the daemon log via the e2e hook (field-evidence hook)", async () => {
    const rv = new FakeRendezvous()
    const logs: string[] = []
    const registry = make(rv, line => logs.push(line))
    const offer = await registry.createOffer({ ttlMs: 60_000 })
    const { client } = await pairViaOffer(rv, offer.url, "phone")
    await vi.waitFor(() => expect(logs.some(l => l.includes("channel up"))).toBe(true))

    ;(client as unknown as { close: (reason?: string) => void }).close("flap: transport reset")
    await vi.waitFor(() => {
      // `daemonHandshakeOverSink`'s log hook (wired in the accept-loop) is
      // the field evidence's exact spot: the reason WAS captured at this
      // layer and discarded. It must now reach the log, labelled with the
      // loop key.
      const line = logs.find(l => l.includes("daemon handshake channel closed by remote after reply"))
      expect(line).toBeDefined()
      expect(line).toContain("handshake channel closed by remote after reply")
    })
  })

  it("the channel-closed log carries the remote close reason", async () => {
    const rv = new FakeRendezvous()
    const logs: string[] = []
    const registry = make(rv, line => logs.push(line))
    const offer = await registry.createOffer({ ttlMs: 60_000 })
    const { client } = await pairViaOffer(rv, offer.url, "phone")
    await vi.waitFor(() => expect(logs.some(l => l.includes("channel up"))).toBe(true))

    ;(client as unknown as { close: (reason?: string) => void }).close("flap: transport reset")
    await vi.waitFor(() => {
      // The closed log now names WHY the channel came down. A TunnelClient's
      // own close is relayed by the E2E layer as the generic "client.close"
      // label; a transport-level reason (the case the instrumentation is
      // for — a flap mid-conversation) flows through verbatim. Assert a
      // reason is present, not a bare "(remote closed without a reason)".
      // (Match the per-channel line specifically — the e2e hook's
      // "handshake channel closed by remote after reply" line also contains
      // the words "channel closed".)
      const line = logs.find(l => /channel closed \(\w+\) for/.test(l))
      expect(line).toBeDefined()
      expect(line).not.toContain("remote closed without a reason")
      expect(line).toMatch(/channel closed \(\w+\) for [0-9a-f]+: \S/)
    })
  })
})
