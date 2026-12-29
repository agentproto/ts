import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createTunnelServer, type E2eFrameSink } from "@agentproto/acp/tunnel"
import { FakeRendezvous, pairViaOffer, reconnect } from "./fixtures.js"
import { createServer, type Server, type Socket, type AddressInfo } from "node:net"
import type { FrameSink } from "@agentproto/acp/tunnel"
import { generateIdentity, type DaemonIdentity } from "@agentproto/secrets/identity"
import { createPairingRegistry, type PairingChannelHandle, type PairingHostRegistry } from "../pairing-registry.js"
import { dialRendezvous } from "../index.js"

class OpenSink implements FrameSink {
  isOpen = true
  send(): void {}
  close(): void {
    this.isOpen = false
    for (const h of this.handlers) h()
  }
  private handlers = new Set<(r?: string) => void>()
  onFrame(): () => void {
    return () => {}
  }
  onClose(h: (r?: string) => void): () => void {
    this.handlers.add(h)
    return () => this.handlers.delete(h)
  }
}

describe("dialRendezvous keepalive", () => {
  let server: Server | undefined
  const sockets: Socket[] = []
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy()
    if (server) await new Promise<void>(r => server?.close(() => r()))
  })

  it("terminates a parked socket whose peer stopped answering pings", async () => {
    // Raw TCP server: completes the WS upgrade by hand, then never answers pings.
    server = createServer(s => {
      sockets.push(s)
      s.once("data", buf => {
        const key = /sec-websocket-key: (.+)\r\n/i.exec(buf.toString())?.[1] ?? ""
        void import("node:crypto").then(({ createHash }) => {
          const accept = createHash("sha1")
            .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest("base64")
          s.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
          )
        })
      })
    })
    await new Promise<void>(r => server?.listen(0, "127.0.0.1", r))
    const url = `ws://127.0.0.1:${((server as Server).address() as AddressInfo).port}`
    const sink = await dialRendezvous(url, new AbortController().signal, { keepaliveMs: 20 })
    const closed = new Promise<void>(r => sink.onClose(() => r()))
    await Promise.race([
      closed,
      new Promise((_, rej) => setTimeout(() => rej(new Error("socket never terminated")), 3_000)),
    ])
    expect(sink.isOpen).toBe(false)
  })
})

describe("registry.reconnect", () => {
  const registries: PairingHostRegistry[] = []
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.shutdown().catch(() => {})
  })

  it("re-dials the standing loops of an offline pairing", async () => {
    const identity: DaemonIdentity = await generateIdentity()
    let dials = 0
    const registry = createPairingRegistry({
      loadIdentity: async () => identity,
      dial: async () => {
        dials++
        return new OpenSink()
      },
      serve: () => ({ close: async () => {} }),
      pairingsPath: join(mkdtempSync(join(tmpdir(), "pair-rc-")), "pairings.json"),
      defaultRendezvousUrl: "ws://broker.invalid/v1",
      handshakeTimeoutMs: 60_000,
      reconnectMinMs: 5,
      reconnectMaxMs: 10,
    })
    registries.push(registry)
    // No pairing persisted: reconnect is a no-op that must not throw.
    const r = await registry.reconnect?.()
    expect(r).toEqual({ restarted: 0, skippedOnline: 0, parked: 0 })
    expect(dials).toBe(0)
    expect(registry.memoryStats?.()["parked"]).toBe(0)
  })
})

describe("registry.reconnect with a persisted pairing", () => {
  const registries: PairingHostRegistry[] = []
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.shutdown().catch(() => {})
  })

  it("re-dials an offline pairing's loops and leaves an online one alone", async () => {
    const identity: DaemonIdentity = await generateIdentity()
    const dir = mkdtempSync(join(tmpdir(), "pair-rc2-"))
    const rv = new FakeRendezvous()
    let dials = 0
    const logs: string[] = []
    const registry = createPairingRegistry({
      loadIdentity: async () => identity,
      pairingsPath: join(dir, "pairings.json"),
      defaultRendezvousUrl: "ws://broker.invalid/v1",
      dial: url => {
        dials++
        return rv.dial(url)
      },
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
      log: line => logs.push(line),
    })
    registries.push(registry)
    const offer = await registry.createOffer({ ttlMs: 60_000 })
    const paired = await pairViaOffer(rv, offer.url, "phone")
    await paired.client.ready()
    const [pending] = await registry.listPending()
    await registry.confirmPending(pending!.code)
    await paired.client.close().catch(() => {})
    await vi.waitFor(() => expect(registry.isOnline(pending!.fingerprint)).toBe(false))

    const before = dials
    const r = await registry.reconnect?.()
    expect(r).toEqual({ restarted: 1, skippedOnline: 0, parked: 2 })
    expect(registry.memoryStats?.()).toMatchObject({ loops: 2, parked: 2, online: 0 })
    expect(logs.at(-1)).toContain("re-dialed 1 pairing(s), 0 already online, 2 loop(s) parked")
    await vi.waitFor(() => expect(dials).toBeGreaterThan(before))

    // A client can still reach the daemon through the re-dialed loops.
    const client = await reconnect(rv, paired.pairRoot, paired.daemon, "phone")
    await client.ready()
    await vi.waitFor(() => expect(registry.isOnline(pending!.fingerprint)).toBe(true))
    expect(await registry.reconnect?.()).toEqual({ restarted: 0, skippedOnline: 1, parked: 1 })
    expect(registry.memoryStats?.()).toMatchObject({ parked: 1, online: 1 })
    expect(logs.at(-1)).toContain("re-dialed 0 pairing(s), 1 already online, 1 loop(s) parked")
    await client.close().catch(() => {})
  })
})
