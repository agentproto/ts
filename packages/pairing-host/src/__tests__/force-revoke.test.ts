/**
 * Forced revocation and tombstone purge: a revoked pairing normally leaves a
 * tombstone that keeps parking on its rendezvous routes for the grace period.
 * `revoke(…, { force: true })` and `purgeRevoked()` drop it at once.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FrameSink } from "@agentproto/acp/tunnel"
import { generateIdentity, type DaemonIdentity } from "@agentproto/secrets/identity"
import { currentEpoch } from "@agentproto/secrets/pairing"
import {
  createPairingRegistry,
  type PairingChannelHandle,
  type PairingHostRegistry,
} from "../pairing-registry.js"

/** A parked socket nobody joins; records whether the daemon closed it. */
class ParkedSink implements FrameSink {
  isOpen = true
  private closeHandlers = new Set<(reason?: string) => void>()
  constructor(readonly url: string) {}
  send(): void {}
  close(reason?: string): void {
    if (!this.isOpen) return
    this.isOpen = false
    for (const handler of [...this.closeHandlers]) handler(reason)
  }
  onFrame(): () => void {
    return () => {}
  }
  onClose(handler: (reason?: string) => void): () => void {
    this.closeHandlers.add(handler)
    return () => this.closeHandlers.delete(handler)
  }
}

const OLD_PHONE = "0123456789abcdef0123456789abcdef"
const OLD_TABLET = "fedcba9876543210fedcba9876543210"
const LIVE = "00112233445566778899aabbccddeeff"

describe("forced revoke and tombstone purge", () => {
  let tmp: string
  let identity: DaemonIdentity
  const registries: PairingHostRegistry[] = []

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "pairing-force-revoke-"))
    identity = await generateIdentity()
  })
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.shutdown().catch(() => {})
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  })

  function make(): { registry: PairingHostRegistry; sinks: ParkedSink[]; logs: string[] } {
    const sinks: ParkedSink[] = []
    const logs: string[] = []
    const registry = createPairingRegistry({
      loadIdentity: async () => identity,
      pairingsPath: join(tmp, "pairings.json"),
      defaultRendezvousUrl: "ws://broker.invalid/v1",
      dial: async url => {
        const sink = new ParkedSink(url)
        sinks.push(sink)
        return sink
      },
      serve: (): PairingChannelHandle => ({ close: async () => {} }),
      log: line => logs.push(line),
      // Long enough that a parked socket stays open while the test looks.
      handshakeTimeoutMs: 60_000,
      reconnectMinMs: 5,
      reconnectMaxMs: 10,
    })
    registries.push(registry)
    return { registry, sinks, logs }
  }

  function tombstone(fingerprint: string, name: string): Record<string, unknown> {
    const at = Date.now()
    const epoch = currentEpoch(at)
    return {
      fingerprint,
      name,
      rendezvousUrl: "ws://broker.invalid/v1",
      revokedAt: new Date(at - 3_600_000).toISOString(),
      expiresAt: new Date(at + 86_400_000).toISOString(),
      routes: [epoch - 1, epoch].map(e => ({ epoch: e, route: `${fingerprint}-route-${e}`, auth: `auth-${e}` })),
    }
  }

  function livePairing(): Record<string, unknown> {
    const now = new Date().toISOString()
    return {
      clientPub: Buffer.alloc(32, 2).toString("base64"),
      name: "current phone",
      fingerprint: LIVE,
      createdAt: now,
      lastSeen: now,
      pairRoot: Buffer.alloc(32, 1).toString("base64"),
      rendezvousUrl: "ws://broker.invalid/v1",
    }
  }

  async function writePairings(pairings: unknown[], revoked: unknown[]): Promise<void> {
    await writeFile(join(tmp, "pairings.json"), JSON.stringify({ v: 2, pairings, revoked }))
  }

  async function onDisk(): Promise<{ pairings?: { fingerprint: string }[]; revoked?: { fingerprint: string }[] }> {
    return JSON.parse(await readFile(join(tmp, "pairings.json"), "utf8"))
  }

  const openFor = (sinks: ParkedSink[], fp: string): ParkedSink[] => sinks.filter(s => s.isOpen && s.url.includes(fp))

  it("purgeRevoked() drops every tombstone, closes its sockets and stops re-dialing", async () => {
    await writePairings([livePairing()], [tombstone(OLD_PHONE, "old phone"), tombstone(OLD_TABLET, "old tablet")])
    const { registry, sinks, logs } = make()
    await registry.startAutoconnect()
    await vi.waitFor(() => {
      expect(openFor(sinks, OLD_PHONE)).toHaveLength(2)
      expect(openFor(sinks, OLD_TABLET)).toHaveLength(2)
    })

    const purged = await registry.purgeRevoked!()
    expect(purged.sort()).toEqual([OLD_PHONE, OLD_TABLET].sort())
    expect(openFor(sinks, OLD_PHONE)).toHaveLength(0)
    expect(openFor(sinks, OLD_TABLET)).toHaveLength(0)
    expect((await onDisk()).revoked ?? []).toEqual([])
    expect(registry.memoryStats?.()["revoked"]).toBe(0)
    expect(logs.some(l => l.includes(`purged revoked ${OLD_PHONE}`))).toBe(true)

    // No re-dial afterwards, and the live pairing is untouched.
    const dialed = sinks.length
    await new Promise(r => setTimeout(r, 100))
    expect(sinks.slice(dialed).filter(s => s.url.includes("-route-"))).toEqual([])
    expect((await registry.list()).map(p => p.fingerprint)).toEqual([LIVE])
  })

  it("purgeRevoked(name) drops only the matching tombstone", async () => {
    await writePairings([], [tombstone(OLD_PHONE, "old phone"), tombstone(OLD_TABLET, "old tablet")])
    const { registry, sinks } = make()
    await registry.startAutoconnect()
    await vi.waitFor(() => expect(openFor(sinks, OLD_TABLET)).toHaveLength(2))

    expect(await registry.purgeRevoked!("old phone")).toEqual([OLD_PHONE])
    expect(openFor(sinks, OLD_PHONE)).toHaveLength(0)
    expect(openFor(sinks, OLD_TABLET)).toHaveLength(2)
    expect((await onDisk()).revoked?.map(r => r.fingerprint)).toEqual([OLD_TABLET])
    expect(await registry.purgeRevoked!("nobody")).toEqual([])
  })

  it("revoke(fp, { force: true }) on an already revoked pairing purges its tombstone", async () => {
    await writePairings([], [tombstone(OLD_PHONE, "old phone")])
    const { registry, sinks } = make()
    await registry.startAutoconnect()
    await vi.waitFor(() => expect(openFor(sinks, OLD_PHONE)).toHaveLength(2))

    // Without force a tombstone is not a pairing: nothing matches.
    expect(await registry.revoke(OLD_PHONE)).toBe(false)
    expect(openFor(sinks, OLD_PHONE)).toHaveLength(2)

    expect(await registry.revoke(OLD_PHONE, { force: true })).toBe(true)
    expect(openFor(sinks, OLD_PHONE)).toHaveLength(0)
    expect((await onDisk()).revoked ?? []).toEqual([])
  })

  it("revoke(live, { force: true }) keeps no tombstone and closes the pairing's sockets", async () => {
    await writePairings([livePairing()], [])
    const { registry, sinks, logs } = make()
    await registry.startAutoconnect()
    await vi.waitFor(() => expect(sinks.filter(s => s.isOpen).length).toBeGreaterThanOrEqual(2))

    expect(await registry.revoke("current phone", { force: true })).toBe(true)
    expect(sinks.filter(s => s.isOpen)).toEqual([])
    const disk = await onDisk()
    expect(disk.pairings ?? []).toEqual([])
    expect(disk.revoked ?? []).toEqual([])
    expect(registry.memoryStats?.()["revoked"]).toBe(0)
    expect(logs.some(l => l.includes("forced, no tombstone"))).toBe(true)

    const dialed = sinks.length
    await new Promise(r => setTimeout(r, 100))
    expect(sinks.length).toBe(dialed)
  })

  it("a plain revoke still leaves a tombstone that keeps parking", async () => {
    await writePairings([livePairing()], [])
    const { registry, sinks } = make()
    await registry.startAutoconnect()
    await vi.waitFor(() => expect(sinks.filter(s => s.isOpen).length).toBeGreaterThanOrEqual(2))

    expect(await registry.revoke(LIVE)).toBe(true)
    expect((await onDisk()).revoked?.map(r => r.fingerprint)).toEqual([LIVE])
    await vi.waitFor(() => expect(sinks.filter(s => s.isOpen).length).toBe(2))
  })
})
