import { describe, it, expect, vi, afterEach } from "vitest"
import { createTunnelServer, type TunnelHttpLogEntry } from "../tunnel/server.js"
import { decodeData } from "../tunnel/node-data.js"
import type { FrameSink } from "../tunnel/transport.js"
import type { TunnelFrame } from "../tunnel/frames.js"

/** FrameSink that records sent frames and exposes the inbound handler so a test
 *  can push host→daemon frames. */
function pairedSink(): {
  sink: FrameSink
  sent: TunnelFrame[]
  push: (frame: TunnelFrame) => void
} {
  const sent: TunnelFrame[] = []
  let open = true
  let onFrame: ((f: TunnelFrame) => void) | undefined
  const sink: FrameSink = {
    send: frame => {
      sent.push(frame)
    },
    close: () => {
      open = false
    },
    onFrame: handler => {
      onFrame = handler
      return () => {}
    },
    onClose: () => () => {},
    get isOpen() {
      return open
    },
  }
  return { sink, sent, push: f => onFrame?.(f) }
}

const responseOf = (sent: TunnelFrame[]) =>
  sent.find(f => f.t === "http_response") as
    | Extract<TunnelFrame, { t: "http_response" }>
    | undefined

const chunksOf = (sent: TunnelFrame[]) =>
  sent.filter(f => f.t === "http_response_chunk") as Extract<
    TunnelFrame,
    { t: "http_response_chunk" }
  >[]

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A `fetch` Response stand-in for a buffered (non-stream) reply. */
function bufferedResponse(status: number, contentType: string, body: string) {
  return {
    status,
    headers: { forEach: (cb: (v: string, k: string) => void) => cb(contentType, "content-type") },
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  }
}

/** A streaming Response whose reader yields `chunks` (each after `gapMs`),
 *  then either ends or — if `stallAtEnd` — hangs forever. */
function streamingResponse(
  chunks: string[],
  gapMs: number,
  stallAtEnd: boolean,
) {
  let i = 0
  const reader = {
    read: () =>
      new Promise<{ done: boolean; value?: Uint8Array }>(resolve => {
        if (i < chunks.length) {
          const c = chunks[i++]!
          setTimeout(() => resolve({ done: false, value: new TextEncoder().encode(c) }), gapMs)
        } else if (stallAtEnd) {
          /* never resolves — simulates a silent upstream stall */
        } else {
          setTimeout(() => resolve({ done: true }), gapMs)
        }
      }),
    cancel: async () => {},
  }
  return {
    status: 200,
    headers: {
      forEach: (cb: (v: string, k: string) => void) =>
        cb("text/event-stream", "content-type"),
    },
    body: { getReader: () => reader },
  }
}

describe("tunnel HTTP forward bounds", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("forwards a buffered response on the happy path", async () => {
    const { sink, sent, push } = pairedSink()
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => bufferedResponse(200, "application/json", '{"ok":true}')),
    )
    createTunnelServer({
      sink,
      authorize: r => r,
      httpUpstream: "http://127.0.0.1:18790",
    })

    push({ t: "http_request", reqId: "h1", method: "GET", path: "/data" })
    await wait(10)

    const res = responseOf(sent)
    expect(res?.status).toBe(200)
    expect(decodeData(res!.body!).toString("utf8")).toBe('{"ok":true}')
  })

  it("replies 504 timeout when a buffered forward exceeds the ceiling", async () => {
    const { sink, sent, push } = pairedSink()
    let sawAbort = false
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              sawAbort = true
              const e = new Error("aborted")
              e.name = "AbortError"
              reject(e)
            })
          }),
      ),
    )
    createTunnelServer({
      sink,
      authorize: r => r,
      httpUpstream: "http://127.0.0.1:18790",
      httpForwardTimeoutMs: 20,
    })

    push({ t: "http_request", reqId: "h2", method: "GET", path: "/slow" })
    await wait(60)

    expect(sawAbort).toBe(true)
    expect(responseOf(sent)).toMatchObject({
      reqId: "h2",
      status: 504,
      error: { code: "timeout" },
    })
  })

  it("the per-frame timeoutMs overrides the server default", async () => {
    const { sink, sent, push } = pairedSink()
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("aborted")
              e.name = "AbortError"
              reject(e)
            })
          }),
      ),
    )
    createTunnelServer({
      sink,
      authorize: r => r,
      httpUpstream: "http://127.0.0.1:18790",
      httpForwardTimeoutMs: 5_000, // would not fire within the test window
    })

    push({ t: "http_request", reqId: "h3", method: "GET", path: "/x", timeoutMs: 20 })
    await wait(60)

    expect(responseOf(sent)).toMatchObject({ reqId: "h3", status: 504 })
  })

  it("ends a stalled stream with upstream_stream_idle_timeout", async () => {
    const { sink, sent, push } = pairedSink()
    // Headers arrive, one chunk flows, then the upstream goes silent forever.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => streamingResponse(["event: hi\n\n"], 0, true)),
    )
    createTunnelServer({
      sink,
      authorize: r => r,
      httpUpstream: "http://127.0.0.1:18790",
      httpStreamIdleTimeoutMs: 25,
    })

    push({ t: "http_request", reqId: "s1", method: "GET", path: "/sse" })
    await wait(80)

    // Head emitted, the one real chunk delivered, then an idle-timeout end.
    expect(sent.some(f => f.t === "http_response_head")).toBe(true)
    const chunks = chunksOf(sent)
    expect(chunks.some(c => c.data)).toBe(true)
    const end = chunks.find(c => c.end)
    expect(end?.error).toMatchObject({ code: "upstream_stream_idle_timeout" })
  })

  it("does not cut a stream that keeps sending within the idle window", async () => {
    const { sink, sent, push } = pairedSink()
    // 3 chunks, 10ms apart, then clean end — all within a 50ms idle window.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => streamingResponse(["a", "b", "c"], 10, false)),
    )
    createTunnelServer({
      sink,
      authorize: r => r,
      httpUpstream: "http://127.0.0.1:18790",
      httpStreamIdleTimeoutMs: 50,
    })

    push({ t: "http_request", reqId: "s2", method: "GET", path: "/sse" })
    await wait(120)

    const chunks = chunksOf(sent)
    expect(chunks.filter(c => c.data).length).toBe(3)
    const end = chunks.find(c => c.end)
    expect(end).toBeDefined()
    expect(end?.error).toBeUndefined() // clean end, not an idle timeout
  })

  it("http_cancel stops a stream: the upstream is aborted and read no further", async () => {
    const { sink, sent, push } = pairedSink()
    let fetchSignal: AbortSignal | undefined
    let cancelled = 0
    const upstream = streamingResponse(["a", "b", "c", "d", "e", "f"], 15, true)
    const reader = upstream.body.getReader()
    upstream.body.getReader = () => ({ ...reader, cancel: async () => void cancelled++ })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        fetchSignal = init?.signal ?? undefined
        return upstream
      }),
    )
    createTunnelServer({ sink, authorize: r => r, httpUpstream: "http://127.0.0.1:18790" })

    push({ t: "http_request", reqId: "c1", method: "GET", path: "/sse" })
    await vi.waitFor(() => expect(chunksOf(sent).length).toBeGreaterThanOrEqual(1))
    push({ t: "http_cancel", reqId: "c1" })
    await wait(60)

    expect(fetchSignal?.aborted).toBe(true)
    expect(cancelled).toBeGreaterThanOrEqual(1)
    const after = chunksOf(sent).length
    await wait(60)
    // Nothing further for the cancelled reqId — no data, no end/error chunk.
    expect(chunksOf(sent).length).toBe(after)
    expect(chunksOf(sent).some(c => c.end || c.error)).toBe(false)
    expect(after).toBeLessThan(6)
  })

  it("http_cancel before the upstream answers sends no response at all", async () => {
    const { sink, sent, push } = pairedSink()
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            )
          }),
      ),
    )
    createTunnelServer({ sink, authorize: r => r, httpUpstream: "http://127.0.0.1:18790" })
    push({ t: "http_request", reqId: "c2", method: "GET", path: "/slow" })
    push({ t: "http_cancel", reqId: "c2" })
    // An unknown / finished reqId is ignored.
    push({ t: "http_cancel", reqId: "nope" })
    await wait(30)
    expect(sent.filter(f => f.t === "http_response" || f.t === "error")).toEqual([])
  })

  describe("onHttpLog", () => {
    it("reports one entry per request: method, path without query, status, bytes, duration", async () => {
      const { sink, push } = pairedSink()
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => bufferedResponse(200, "application/json", '{"ok":true}')),
      )
      const logs: TunnelHttpLogEntry[] = []
      createTunnelServer({
        sink,
        authorize: r => r,
        httpUpstream: "http://127.0.0.1:18790",
        onHttpLog: e => logs.push(e),
      })

      push({ t: "http_request", reqId: "l1", method: "GET", path: "/data?token=secret&x=1" })
      await wait(20)

      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatchObject({ method: "GET", path: "/data", status: 200, bytes: 11, early: false })
      expect(logs[0]!.durationMs).toBeGreaterThanOrEqual(0)
      expect(JSON.stringify(logs[0])).not.toContain("secret")
    })

    it("flags a request cancelled by the peer as early", async () => {
      const { sink, push } = pairedSink()
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: string, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                const e = new Error("aborted")
                e.name = "AbortError"
                reject(e)
              })
            }),
        ),
      )
      const logs: TunnelHttpLogEntry[] = []
      createTunnelServer({
        sink,
        authorize: r => r,
        httpUpstream: "http://127.0.0.1:18790",
        onHttpLog: e => logs.push(e),
      })

      push({ t: "http_request", reqId: "l2", method: "GET", path: "/slow" })
      await wait(10)
      push({ t: "http_cancel", reqId: "l2" })
      await wait(20)

      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatchObject({ path: "/slow", early: true })
    })
  })
})
