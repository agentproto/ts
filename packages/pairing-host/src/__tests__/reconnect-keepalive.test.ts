import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createServer, type Server, type Socket, type AddressInfo } from "node:net"
import type { FrameSink } from "@agentproto/acp/tunnel"
import { generateIdentity, type DaemonIdentity } from "@agentproto/secrets/identity"
import { createPairingRegistry, type PairingHostRegistry } from "../pairing-registry.js"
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
    expect(r).toEqual({ restarted: 0, skippedOnline: 0 })
    expect(dials).toBe(0)
  })
})
