/**
 * Recovery: a browser that lost its pair root re-attaches to its pairing with a
 * recovery secret registered at first contact. See "Recovery" in
 * pairing-registry.ts.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTunnelServer, type E2eFrameSink } from "@agentproto/acp/tunnel"
import { generateIdentity, type DaemonIdentity } from "@agentproto/secrets/identity"
import { recoveryRegistration, deriveRecoveryTokens } from "@agentproto/secrets/pairing"
import {
  createPairingRegistry,
  type PairingChannelHandle,
  type PairingHostRegistry,
} from "../index.js"
import { FakeRendezvous, pairViaOffer, reconnect, recoverWith, acceptHandshake } from "./fixtures.js"

const DAY = 86_400_000

describe("pairing recovery", () => {
  let tmp: string
  let identity: DaemonIdentity
  let clock: number
  let lines: string[]
  const registries: PairingHostRegistry[] = []

  const make = (rv: FakeRendezvous, opts: { recoveryTtlMs?: number; recoveryMaxFailures?: number } = {}) => {
    const registry = createPairingRegistry({
      loadIdentity: async () => identity,
      pairingsPath: join(tmp, "pairings.json"),
      defaultRendezvousUrl: "ws://broker.invalid/v1",
      dial: rv.dial,
      serve: (sink: E2eFrameSink): PairingChannelHandle => {
        const server = createTunnelServer({
          sink,
          authorize: () => null,
          httpUpstream: "http://127.0.0.1:1/upstream",
          label: "test-host",
          pty: false,
        })
        return { close: () => server.close() }
      },
      handshakeTimeoutMs: 5_000,
      reconnectMinMs: 20,
      reconnectMaxMs: 100,
      now: () => clock,
      log: l => lines.push(l),
      ...opts,
    })
    registries.push(registry)
    return registry
  }

  /** Pair a client that registers `secret`, confirm it, return what it holds. */
  async function pairedWith(rv: FakeRendezvous, registry: PairingHostRegistry, secret: string | null) {
    const offer = await registry.createOffer({ ttlMs: 60_000 })
    const paired = await pairViaOffer(rv, offer.url, "phone", {
      ...(secret ? { recovery: await recoveryRegistration(secret) } : {}),
      persisted: "no",
    })
    await paired.client.ready()
    const [pending] = await registry.listPending()
    await registry.confirmPending(pending!.code)
    await registry.startAutoconnect()
    await paired.client.close().catch(() => {})
    return { ...paired, fingerprint: pending!.fingerprint }
  }

  const fileRecord = async () => JSON.parse(await readFile(join(tmp, "pairings.json"), "utf8")).pairings[0]

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "pairing-recovery-"))
    identity = await generateIdentity()
    clock = Date.now() - 1_000
    lines = []
  })
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.shutdown().catch(() => {})
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  })

  it("stores only the route and a hash of the proof, never the secret or the auth token", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv)
    const secret = "s".repeat(43)
    await pairedWith(rv, registry, secret)
    const rec = await fileRecord()
    const tokens = await deriveRecoveryTokens(secret)
    expect(rec.recovery.route).toBe(tokens.route)
    const raw = JSON.stringify(rec)
    expect(raw).not.toContain(secret)
    expect(raw).not.toContain(tokens.auth)
    // not exposed through list() either
    expect((await registry.list())[0]).not.toHaveProperty("recovery")
  })

  it("recovers a lost key: rotates the root, invalidates the old key, renews the secret", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv)
    const secret = "a".repeat(43)
    const old = await pairedWith(rv, registry, secret)
    const before = await fileRecord()

    const nextSecret = "b".repeat(43)
    const next = await recoveryRegistration(nextSecret)
    const { client, pairRoot } = await recoverWith(rv, secret, next, old.daemon, "phone", { persisted: "yes" })
    await client.ready()
    expect(pairRoot).not.toBe(old.pairRoot)

    const after = await fileRecord()
    expect(after.pairRoot).toBe(pairRoot)
    expect(after.fingerprint).toBe(before.fingerprint)
    expect(after.recovery.route).toBe(next.route)
    expect(after.recovery.verifier).toBe(next.verifier)
    expect(lines.some(l => l.includes("recovered") && l.includes("key rotated"))).toBe(true)
    await client.close().catch(() => {})

    // The new key reconnects...
    const again = await reconnect(rv, pairRoot, old.daemon, "phone")
    await again.ready()
    await again.close().catch(() => {})
    // ...the old key no longer can: nothing is parked on its routes any more.
    await expect(reconnect(rv, old.pairRoot, old.daemon, "phone")).rejects.toThrow()
  }, 15_000)

  it("a secret is single-use: replaying the consumed one is refused", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv)
    const secret = "c".repeat(43)
    const old = await pairedWith(rv, registry, secret)
    const next = await recoveryRegistration("d".repeat(43))
    const first = await recoverWith(rv, secret, next, old.daemon, "phone")
    await first.client.ready()
    await first.client.close().catch(() => {})
    // The old route is no longer parked (the registration moved to `next`).
    await expect(recoverWith(rv, secret, next, old.daemon, "phone")).rejects.toThrow()
  }, 15_000)

  it("rejects a wrong secret and disables recovery after the failure ceiling", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv, { recoveryMaxFailures: 2 })
    const secret = "e".repeat(43)
    const old = await pairedWith(rv, registry, secret)
    const good = await deriveRecoveryTokens(secret)
    const next = await recoveryRegistration("f".repeat(43))

    // Right route (a broker could know it), wrong proof.
    for (let i = 0; i < 2; i++) {
      const raw = await rv.dialClient(good.route)
      await expect(
        acceptHandshake(raw, old.daemon.x, old.daemon.ed, "wrong-proof", "phone", { recovery: next }),
      ).rejects.toThrow()
    }
    await expect.poll(async () => (await fileRecord()).recovery.failures).toBe(2)
    expect(lines.some(l => l.includes("recovery") && l.includes("disabled"))).toBe(true)
    // Even the right secret is now refused: nothing parks on the route.
    await expect(recoverWith(rv, secret, next, old.daemon, "phone")).rejects.toThrow()
    // An authenticated reconnect re-enables it.
    const c = await reconnect(rv, old.pairRoot, old.daemon, "phone")
    await c.ready()
    await c.close().catch(() => {})
    await expect.poll(async () => (await fileRecord()).recovery.failures).toBe(0)
  }, 20_000)

  it("refuses an expired recovery registration", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv, { recoveryTtlMs: DAY })
    const secret = "g".repeat(43)
    const old = await pairedWith(rv, registry, secret)
    clock += 2 * DAY
    const next = await recoveryRegistration("h".repeat(43))
    await expect(recoverWith(rv, secret, next, old.daemon, "phone")).rejects.toThrow()
    // Still the old pair root: nothing rotated.
    expect((await fileRecord()).pairRoot).toBe(old.pairRoot)
  }, 15_000)

  it("tells a revoked device so instead of recovering it", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv)
    const secret = "i".repeat(43)
    const old = await pairedWith(rv, registry, secret)
    expect(await registry.revoke("phone")).toBe(true)
    const next = await recoveryRegistration("j".repeat(43))
    const tokens = await deriveRecoveryTokens(secret)
    const raw = await rv.dialClient(tokens.route)
    const { client } = await acceptHandshake(raw, old.daemon.x, old.daemon.ed, tokens.auth, "phone", { recovery: next })
    await expect(client.ready().then(() => client.forwardHttp({ method: "GET", path: "/" }))).rejects.toThrow()
    expect(lines.some(l => l.includes("refused revoked pairing"))).toBe(true)
    expect(await registry.list()).toEqual([])
  }, 15_000)

  it("keeps an old pairing without a recovery secret working and unrecoverable", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv)
    const old = await pairedWith(rv, registry, null)
    expect(await fileRecord()).not.toHaveProperty("recovery")
    const c = await reconnect(rv, old.pairRoot, old.daemon, "phone")
    await c.ready()
    await c.close().catch(() => {})
    expect(rv.dialedUrls.some(u => u.includes("recover"))).toBe(false)
  })

  it("logs the persisted report on every handshake line", async () => {
    const rv = new FakeRendezvous()
    const registry = make(rv)
    const old = await pairedWith(rv, registry, "k".repeat(43))
    const c1 = await reconnect(rv, old.pairRoot, old.daemon, "phone", { persisted: "yes" })
    await c1.ready()
    await c1.close().catch(() => {})
    const c2 = await reconnect(rv, old.pairRoot, old.daemon, "phone")
    await c2.ready()
    await c2.close().catch(() => {})
    const hs = lines.filter(l => l.startsWith("[pairing] handshake ok "))
    expect(hs.some(l => l.endsWith("persisted=no"))).toBe(true) // first contact
    expect(hs.some(l => l.endsWith("persisted=yes"))).toBe(true)
    expect(hs.some(l => l.endsWith("persisted=unknown"))).toBe(true)
    // Short fingerprint only, no secret material.
    expect(hs.every(l => /^\[pairing\] handshake ok [0-9a-f]{8} persisted=/.test(l))).toBe(true)
  }, 15_000)
})
