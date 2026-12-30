/**
 * Regression: a page opened, closed and reopened ten times gets its first
 * list under 2 s each time. The service worker gets a fresh TunnelClient on
 * every reopen; the old socket is torn down abruptly (a browser stopping a
 * worker), while the daemon re-parks on its epoch route.
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { WebSocket as WsWebSocket } from "ws"
import { connect, type TunnelClient } from "../client.js"
import type { WebSocketConstructor } from "../channel.js"
import { pairFromOffer } from "../pair.js"
import { startDaemon, type Daemon } from "./harness.js"

let daemon: Daemon | null = null

afterEach(async () => {
  await daemon?.teardown()
  daemon = null
})

describe("page reopened after its worker went away", () => {
  it("gets the list under 2 s on each of 10 open/close/reopen cycles", async () => {
    // The daemon's next park lands a beat after the new client dials, as it
    // does when a page closes and the daemon re-parks its epoch connection.
    const d = await startDaemon({ dialDelayMs: 30 })
    daemon = d
    const sockets: WsWebSocket[] = []
    const WebSocket = class extends WsWebSocket {
      constructor(url: string) {
        super(url)
        sockets.push(this)
      }
    } as unknown as WebSocketConstructor

    const credential = await (await pairFromOffer(await d.offer(), { WebSocket, clientName: "phone@test" })).confirm()
    await vi.waitFor(() => expect(d.rendezvous.stats.parked).toBeGreaterThanOrEqual(1))

    const times: number[] = []
    let current: TunnelClient | null = null
    try {
      for (let i = 0; i < 10; i++) {
        const client = connect(credential, {
          WebSocket,
          reconnectMinMs: 50,
          reconnectMaxMs: 200,
          handshakeTimeoutMs: 3_000,
          greetingTimeoutMs: 3_000,
        })
        current = client
        const startedAt = performance.now()
        const res = await Promise.race([
          client.fetch("/sessions"),
          new Promise<never>((_, reject) => {
            const timer = setTimeout(() => reject(new Error(`list timed out (cycle ${i + 1})`)), 10_000)
            timer.unref?.()
          }),
        ])
        const ms = performance.now() - startedAt
        times.push(Math.round(ms))
        expect(res.status).toBe(200)
        expect(await res.text()).toContain("/sessions")
        // The page closed and the browser stopped its worker: the socket goes
        // away without a clean close, like a tab killed mid-flight.
        const live = [...sockets].reverse().find(ws => ws.readyState === WsWebSocket.OPEN)
        client.close()
        current = null
        live?.terminate()
        // The browser dropped the old worker's socket: wait until the relay
        // tore that splice down, so the next open dials an unparked route.
        while (d.rendezvous.stats.active !== 0) await new Promise(r => setTimeout(r, 1))
      }
    } finally {
      current?.close()
      console.log(
        "reopen cycles (ms):",
        times.join(", "),
        "max:",
        times.length ? Math.max(...times) : "n/a",
      )
    }
    expect(times).toHaveLength(10)
    expect(Math.max(...times)).toBeLessThan(2_000)
  }, 60_000)
})
