import { describe, expect, it } from "vitest"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { WebSocket, WebSocketServer, type RawData } from "ws"
import { wrapWebSocket, type WebSocketLike } from "@agentproto/acp/tunnel"

describe("wrapWebSocket over the real ws package", () => {
  it("delivers a held frame and 50 messages sent in one write, then close once", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 })
    await once(wss, "listening")
    const port = (wss.address() as AddressInfo).port
    const serverConn = once(wss, "connection")
    const client = new WebSocket(`ws://127.0.0.1:${port}`)
    await once(client, "open")
    const [serverWs] = (await serverConn) as [WebSocket]

    try {
      const sink = wrapWebSocket(client as unknown as WebSocketLike)
      serverWs.send(JSON.stringify({ t: "pong", nonce: "held" }))
      await new Promise(r => setTimeout(r, 20))

      const got: string[] = []
      const closes: string[] = []
      let started = false
      // Run before wrapWebSocket's own message listener on the first burst
      // event, so onFrame registers while 50 messages arrive in one chunk.
      client.prependListener("message", (_data: RawData) => {
        if (started) return
        started = true
        sink.onFrame(frame => {
          if (frame.t === "pong") got.push(frame.nonce)
        })
      })
      sink.onClose(reason => closes.push(reason ?? ""))

      const raw = (serverWs as unknown as { _socket: { cork(): void; uncork(): void } })._socket
      raw.cork()
      for (let i = 0; i < 50; i++) {
        serverWs.send(JSON.stringify({ t: "pong", nonce: `m${i}`, pad: "x".repeat(64) }))
      }
      raw.uncork()
      serverWs.close(1000, "done")

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out after ${got.length} frames`)), 3_000)
        const check = (): void => {
          if (closes.length > 0) {
            clearTimeout(timer)
            resolve()
          } else setTimeout(check, 5)
        }
        check()
      })
      await new Promise(r => setTimeout(r, 20))
      expect(got[0]).toBe("held")
      expect(got).toHaveLength(51)
      expect(got.slice(1)).toEqual(Array.from({ length: 50 }, (_, i) => `m${i}`))
      expect(closes).toHaveLength(1)
    } finally {
      client.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    }
  })
})
