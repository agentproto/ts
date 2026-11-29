/**
 * A live MJPEG feed (`multipart/x-mixed-replace`, the daemon's
 * `/sessions/:id/live.mjpeg` relay) never ends on its own. It must go through
 * the streamed response path like SSE: frames reach the client as they are
 * produced, and the request-level forward timeout does not cut the feed.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { createTunnelClient, createTunnelServer, type FrameSink, type TunnelFrame } from "../tunnel/index.js"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function pair(): { a: FrameSink; b: FrameSink } {
  const make = (peer: () => Set<(f: TunnelFrame) => void>) => {
    const handlers = new Set<(f: TunnelFrame) => void>()
    const sink: FrameSink & { handlers: typeof handlers } = {
      handlers,
      isOpen: true,
      send(frame) {
        setImmediate(() => {
          for (const h of peer()) h(frame)
        })
      },
      close() {},
      onFrame: h => (handlers.add(h), () => handlers.delete(h)),
      onClose: () => () => {},
    }
    return sink
  }
  const a = make(() => b.handlers)
  const b = make(() => a.handlers)
  return { a, b }
}

describe("tunnel server: multipart/x-mixed-replace is streamed", () => {
  it("delivers the first part while the upstream is still open, past the forward timeout", async () => {
    let upstreamCtl: ReadableStreamDefaultController<Uint8Array> | null = null
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                upstreamCtl = c
                c.enqueue(new TextEncoder().encode("--frame\r\npart-1\r\n"))
              },
            }),
            { headers: { "content-type": "multipart/x-mixed-replace; boundary=frame" } },
          ),
      ),
    )
    const { a, b } = pair()
    createTunnelServer({
      sink: b,
      authorize: r => r,
      httpUpstream: "http://127.0.0.1:1",
      httpForwardTimeoutMs: 50,
    })
    const client = createTunnelClient({ sink: a })
    const res = await client.forwardHttpStream({ method: "GET", path: "/sessions/s/live.mjpeg" })
    const reader = res.body.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain("part-1")

    // Past the (tiny) forward timeout the feed is still alive and delivers.
    await new Promise(r => setTimeout(r, 150))
    upstreamCtl!.enqueue(new TextEncoder().encode("--frame\r\npart-2\r\n"))
    const second = await reader.read()
    expect(new TextDecoder().decode(second.value)).toContain("part-2")
    await reader.cancel()
  })
})
