import { describe, it, expect, afterEach, vi } from "vitest"
import { createServer, type Server, type Socket } from "node:net"
import type { AddressInfo } from "node:net"
import { WebSocket as WsWebSocket } from "ws"
import { createRendezvousServer } from "../../../rendezvous/src/server.js"
import { dialRendezvous } from "../index.js"

describe("dialRendezvous abort during CONNECTING", () => {
  let server: Server
  const sockets: Socket[] = []
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy()
    await new Promise<void>(r => server.close(() => r()))
  })

  async function silentServer(): Promise<string> {
    server = createServer(s => sockets.push(s))
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it("rejects cleanly and raises no unhandled 'error' when aborted mid-handshake", async () => {
    const url = await silentServer()
    const uncaught: unknown[] = []
    const onUncaught = (e: unknown): void => void uncaught.push(e)
    process.on("uncaughtException", onUncaught)
    try {
      const ac = new AbortController()
      const p = dialRendezvous(url, ac.signal)
      setTimeout(() => ac.abort(), 50)
      await expect(p).rejects.toThrow("dial aborted")
      // ws emits its "closed before the connection was established" error on a later tick
      await new Promise(r => setTimeout(r, 100))
      expect(uncaught).toEqual([])
    } finally {
      process.off("uncaughtException", onUncaught)
    }
  })

  it("rejects with a distinct timeout error when the WS handshake stalls", async () => {
    const url = await silentServer()
    const ac = new AbortController()
    await expect(
      dialRendezvous(url, ac.signal, { handshakeTimeoutMs: 25 }),
    ).rejects.toMatchObject({
      name: "RendezvousDialTimeoutError",
      code: "ETIMEDOUT",
      message: expect.stringContaining("timed out after 25ms"),
    })
  })

  it("rejects when the signal is already aborted", async () => {
    const url = await silentServer()
    const ac = new AbortController()
    ac.abort()
    await expect(dialRendezvous(url, ac.signal)).rejects.toThrow("dial aborted")
    await new Promise(r => setTimeout(r, 100))
  })
})

describe("dialRendezvous adapts synchronously on open", () => {
  it("receives a frame flushed with the splice on open", async () => {
    const rendezvous = createRendezvousServer({ parkTimeoutMs: 5_000 })
    const { port } = await rendezvous.listen(0, "127.0.0.1")
    const base = `ws://127.0.0.1:${port}/v1`
    const raw = new WsWebSocket(`${base}?side=client&t=tok-dial-early`)
    await new Promise<void>((resolve, reject) => {
      raw.once("open", () => resolve())
      raw.once("error", reject)
    })
    raw.send(JSON.stringify({ t: "pong", nonce: "early" }))
    await new Promise(r => setTimeout(r, 20))
    try {
      const sink = await dialRendezvous(`${base}?side=daemon&t=tok-dial-early`, new AbortController().signal)
      const got: string[] = []
      sink.onFrame(frame => {
        if (frame.t === "pong") got.push(frame.nonce)
      })
      await vi.waitFor(() => expect(got).toEqual(["early"]))
      sink.close("done")
    } finally {
      raw.close()
      await rendezvous.close()
    }
  })
})
