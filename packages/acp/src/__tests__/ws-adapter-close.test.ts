import { describe, expect, it } from "vitest"
import { wrapWebSocket, type WebSocketLike } from "../tunnel/ws-adapter.js"
import { E2eError } from "../tunnel/e2e.js"
import { acceptSinkE2E, connectSinkE2E } from "../tunnel/tunnel-e2e.js"
import { createTunnelClient } from "../tunnel/client.js"
import { createTunnelServer } from "../tunnel/server.js"

function fakeSocket() {
  const handlers: Record<string, Array<(ev: never) => void>> = {}
  const ws = {
    readyState: 1,
    sent: [] as string[],
    send(data: string) {
      ws.sent.push(data)
    },
    close(code?: number, reason?: string) {
      ws.closedWith = [code, reason]
    },
    addEventListener(event: string, handler: (ev: never) => void) {
      ;(handlers[event] ??= []).push(handler)
    },
    fire(event: string, ev: object = {}) {
      for (const h of handlers[event] ?? []) h(ev as never)
    },
    closedWith: undefined as [number?, string?] | undefined,
  }
  return ws as typeof ws & WebSocketLike
}

describe("wrapWebSocket early frames", () => {
  const message = (nonce: string): { data: string } => ({ data: JSON.stringify({ t: "pong", nonce }) })

  it("replays frames received before the first subscriber in a microtask, in order, once", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    ws.fire("message", message("a"))
    ws.fire("message", message("b"))

    const first: string[] = []
    sink.onFrame(f => first.push((f as { nonce: string }).nonce))
    expect(first).toEqual([])
    // A live frame arriving before the replay microtask must not overtake the
    // held ones.
    ws.fire("message", message("c"))
    await Promise.resolve()
    expect(first).toEqual(["a", "b", "c"])

    const second: string[] = []
    sink.onFrame(f => second.push((f as { nonce: string }).nonce))
    ws.fire("message", message("d"))
    expect(first).toEqual(["a", "b", "c", "d"])
    expect(second).toEqual(["d"])
  })

  it("still reports a close or error that happened before the first subscriber", async () => {
    const closed = fakeSocket()
    const sinkClosed = wrapWebSocket(closed)
    closed.fire("close", { code: 1006, reason: "" })
    const reasons: Array<string | undefined> = []
    sinkClosed.onClose(r => reasons.push(r))
    expect(reasons).toEqual([])
    await Promise.resolve()
    expect(reasons).toEqual(["transport.closed (code=1006)"])

    const errored = fakeSocket()
    const sinkErrored = wrapWebSocket(errored)
    errored.fire("error", { message: "boom" })
    const errorReasons: Array<string | undefined> = []
    sinkErrored.onClose(r => errorReasons.push(r))
    expect(errorReasons).toEqual([])
    await Promise.resolve()
    expect(errorReasons).toEqual(["boom"])
  })

  it("never invokes a self-unsubscribing handler during registration", async () => {
    const closed = fakeSocket()
    const sink = wrapWebSocket(closed)
    closed.fire("close", { code: 1006, reason: "" })
    const reasons: Array<string | undefined> = []
    let closeCalls = 0
    const offClose = sink.onClose(r => {
      closeCalls++
      reasons.push(r)
      offClose()
    })
    expect(closeCalls).toBe(0)
    await Promise.resolve()
    expect(closeCalls).toBe(1)
    expect(reasons).toEqual(["transport.closed (code=1006)"])
    await Promise.resolve()
    expect(closeCalls).toBe(1)

    let cancelledCalls = 0
    const offCancelledClose = sink.onClose(() => {
      cancelledCalls++
    })
    offCancelledClose()
    await Promise.resolve()
    expect(cancelledCalls).toBe(0)

    const held = fakeSocket()
    const sinkHeld = wrapWebSocket(held)
    held.fire("message", message("a"))
    held.fire("message", message("b"))
    const got: string[] = []
    const offFrame = sinkHeld.onFrame(f => {
      got.push((f as { nonce: string }).nonce)
      offFrame()
    })
    expect(got).toEqual([])
    await Promise.resolve()
    expect(got).toEqual(["a"])
    // Frame 2 stayed held and is delivered to the next subscriber, once.
    const next: string[] = []
    sinkHeld.onFrame(f => next.push((f as { nonce: string }).nonce))
    expect(next).toEqual([])
    await Promise.resolve()
    expect(next).toEqual(["b"])
    await Promise.resolve()
    expect(got).toEqual(["a"])
    expect(next).toEqual(["b"])

    const cancelled = fakeSocket()
    const sinkCancelled = wrapWebSocket(cancelled)
    cancelled.fire("message", message("a"))
    cancelled.fire("message", message("b"))
    const before: string[] = []
    const after: string[] = []
    const offCancelled = sinkCancelled.onFrame(f => before.push((f as { nonce: string }).nonce))
    offCancelled()
    sinkCancelled.onFrame(f => after.push((f as { nonce: string }).nonce))
    await Promise.resolve()
    expect(before).toEqual([])
    expect(after).toEqual(["a", "b"])
  })

  it("does not deliver to a handler unsubscribed by an earlier handler on the same frame", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    const first: string[] = []
    const second: string[] = []
    sink.onFrame(f => {
      first.push((f as { nonce: string }).nonce)
      offSecond()
    })
    const offSecond = sink.onFrame(f => second.push((f as { nonce: string }).nonce))
    ws.fire("message", message("a"))
    await Promise.resolve()
    expect(first).toEqual(["a"])
    expect(second).toEqual([])
  })

  it("hands held frame 2 to the next subscriber when the first leaves on frame 1", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    ws.fire("message", message("a"))
    ws.fire("message", message("b"))
    const first: string[] = []
    const second: string[] = []
    const third: string[] = []
    const offFirst = sink.onFrame(f => {
      first.push((f as { nonce: string }).nonce)
      offFirst()
    })
    sink.onFrame(f => second.push((f as { nonce: string }).nonce))
    await Promise.resolve()
    // Both were subscribed when frame 1 was delivered; frame 2 goes to the
    // remaining subscriber only, once each.
    expect(first).toEqual(["a"])
    expect(second).toEqual(["a", "b"])
    // A new subscriber gets neither delivered frame again.
    sink.onFrame(f => third.push((f as { nonce: string }).nonce))
    ws.fire("message", message("c"))
    expect(first).toEqual(["a"])
    expect(second).toEqual(["a", "b", "c"])
    expect(third).toEqual(["c"])
  })

  it("delivers only one close when an error is followed by a close event", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    const reasons: Array<string | undefined> = []
    sink.onClose(r => reasons.push(r))
    ws.fire("error", { message: "boom" })
    ws.fire("close", { code: 1006, reason: "" })
    expect(reasons).toEqual(["boom"])
    await Promise.resolve()
    expect(reasons).toEqual(["boom"])

    const lateWs = fakeSocket()
    const lateSink = wrapWebSocket(lateWs)
    lateWs.fire("error", { message: "boom" })
    lateWs.fire("close", { code: 1006, reason: "" })
    const lateReasons: Array<string | undefined> = []
    lateSink.onClose(r => lateReasons.push(r))
    await Promise.resolve()
    expect(lateReasons).toEqual(["boom"])

    const afterCloseWs = fakeSocket()
    const afterCloseSink = wrapWebSocket(afterCloseWs)
    afterCloseWs.fire("close", { code: 1006, reason: "" })
    afterCloseWs.fire("error", { message: "late error" })
    const afterCloseReasons: Array<string | undefined> = []
    afterCloseSink.onClose(r => afterCloseReasons.push(r))
    await Promise.resolve()
    expect(afterCloseReasons).toEqual(["transport.closed (code=1006)"])
  })

  it("keeps held frames, then live frames, then the close", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    ws.fire("message", message("a"))
    const events: string[] = []
    sink.onFrame(f => events.push(`frame:${(f as { nonce: string }).nonce}`))
    let closes = 0
    sink.onClose(r => {
      closes++
      events.push(`close:${r}`)
    })
    ws.fire("message", message("b"))
    ws.fire("close", { code: 1006, reason: "" })
    expect(events).toEqual(["frame:a", "frame:b", "close:transport.closed (code=1006)"])
    await Promise.resolve()
    expect(events).toEqual(["frame:a", "frame:b", "close:transport.closed (code=1006)"])
    expect(closes).toBe(1)
  })

  it("delivers a close registered after the close event while a replay is pending", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    ws.fire("message", message("a"))
    const frames: string[] = []
    const closes: string[] = []
    sink.onFrame(f => frames.push((f as { nonce: string }).nonce))
    ws.fire("close", { code: 1006, reason: "" })
    sink.onClose(r => closes.push(r ?? ""))
    await Promise.resolve()
    expect(frames).toEqual(["a"])
    expect(closes).toEqual(["transport.closed (code=1006)"])
    await Promise.resolve()
    expect(closes).toHaveLength(1)
  })

  it("keeps draining and delivers the close after a handler throws during a drain", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    ws.fire("message", message("a"))
    const got: string[] = []
    const closes: string[] = []
    sink.onFrame(f => {
      const nonce = (f as { nonce: string }).nonce
      got.push(nonce)
      if (nonce === "a") throw new Error("boom")
    })
    sink.onClose(r => closes.push(r ?? ""))
    ws.fire("message", message("b"))
    ws.fire("close", { code: 1006, reason: "" })
    const uncaught: unknown[] = []
    const onUncaught = (err: unknown): void => {
      uncaught.push(err)
    }
    process.on("uncaughtException", onUncaught)
    try {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    } finally {
      process.off("uncaughtException", onUncaught)
    }
    expect(uncaught).toHaveLength(1)
    expect(got).toEqual(["a", "b"])
    expect(closes).toEqual(["transport.closed (code=1006)"])
  })

  it("delivers a held frame and 50 live 1 KiB frames in order, then close once", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    const oneK = (nonce: string): { data: string } => ({
      data: JSON.stringify({ t: "pong", nonce, pad: "x".repeat(1024) }),
    })
    ws.fire("message", message("held"))
    const got: string[] = []
    const closes: string[] = []
    sink.onFrame(f => got.push((f as { nonce: string }).nonce))
    sink.onClose(r => closes.push(r ?? ""))
    for (let i = 0; i < 50; i++) ws.fire("message", oneK(`live-${i}`))
    ws.fire("close", { code: 1006, reason: "" })
    expect(got).toEqual(["held", ...Array.from({ length: 50 }, (_, i) => `live-${i}`)])
    expect(closes).toEqual(["transport.closed (code=1006)"])
    await Promise.resolve()
    expect(closes).toHaveLength(1)
  })

  it("delivers all 51 frames and the close when the handler throws on the first", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    const oneK = (nonce: string): { data: string } => ({
      data: JSON.stringify({ t: "pong", nonce, pad: "x".repeat(1024) }),
    })
    ws.fire("message", message("held"))
    const got: string[] = []
    const closes: string[] = []
    sink.onFrame(f => {
      const nonce = (f as { nonce: string }).nonce
      got.push(nonce)
      if (nonce === "held") throw new Error("boom")
    })
    sink.onClose(r => closes.push(r ?? ""))
    const uncaught: unknown[] = []
    const onUncaught = (err: unknown): void => {
      uncaught.push(err)
    }
    process.on("uncaughtException", onUncaught)
    try {
      for (let i = 0; i < 50; i++) ws.fire("message", oneK(`live-${i}`))
      ws.fire("close", { code: 1006, reason: "" })
      await Promise.resolve()
      await Promise.resolve()
    } finally {
      process.off("uncaughtException", onUncaught)
    }
    expect(uncaught).toHaveLength(1)
    expect(got).toEqual(["held", ...Array.from({ length: 50 }, (_, i) => `live-${i}`)])
    expect(closes).toEqual(["transport.closed (code=1006)"])
  })

  it("delivers an early close after a held frame even if onClose registered first", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    ws.fire("message", message("a"))
    ws.fire("close", { code: 1006, reason: "" })
    const events: string[] = []
    sink.onClose(r => events.push(`close:${r}`))
    sink.onFrame(f => events.push(`frame:${(f as { nonce: string }).nonce}`))
    await Promise.resolve()
    expect(events).toEqual(["frame:a", "close:transport.closed (code=1006)"])
  })

  it("runs connectSinkE2E normally against a socket closed before it starts", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    ws.fire("close", { code: 1006, reason: "" })
    const err = await connectSinkE2E(
      sink,
      new Uint8Array([1, 2, 3]),
      async () => ({ sendKey: new Uint8Array(32), recvKey: new Uint8Array(32) }),
      { timeoutMs: 200 },
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(E2eError)
    expect((err as E2eError).code).toBe("decode")
    expect((err as E2eError).message).toContain("transport closed during e2e negotiation")
  })

  it("discards early frames past the bounds without closing the shared socket", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    const reasons: Array<string | undefined> = []
    sink.onClose(r => reasons.push(r))
    ws.fire("message", message("a"))
    ws.fire("message", message("b"))
    ws.fire("message", message("c"))
    ws.fire("message", message("d"))
    expect(ws.closedWith).toBeUndefined()
    expect(reasons).toEqual([])
    expect(sink.isOpen).toBe(true)
    const got: string[] = []
    sink.onFrame(f => got.push((f as { nonce: string }).nonce))
    expect(got).toEqual([])
    await Promise.resolve()
    expect(got).toEqual([])
    ws.fire("message", message("live"))
    expect(got).toEqual(["live"])
    expect(sink.isOpen).toBe(true)

    const big = fakeSocket()
    const bigSink = wrapWebSocket(big)
    big.fire("message", { data: JSON.stringify({ t: "e2e", n: 1, d: "a".repeat(9 * 1024) }) })
    const bigGot: string[] = []
    bigSink.onFrame(f => bigGot.push(f.t))
    await Promise.resolve()
    expect(bigGot).toEqual([])
    expect(big.closedWith).toBeUndefined()
    expect(bigSink.isOpen).toBe(true)

    // Two frames each under the byte cap but together over it are discarded.
    const sum = fakeSocket()
    const sumSink = wrapWebSocket(sum)
    sum.fire("message", { data: JSON.stringify({ t: "e2e", n: 1, d: "a".repeat(5 * 1024) }) })
    sum.fire("message", { data: JSON.stringify({ t: "e2e", n: 2, d: "b".repeat(5 * 1024) }) })
    const sumGot: number[] = []
    sumSink.onFrame(f => {
      if (f.t === "e2e") sumGot.push(f.n)
    })
    await Promise.resolve()
    expect(sumGot).toEqual([])
    expect(sumSink.isOpen).toBe(true)
  })

  it("runs connectSinkE2E and acceptSinkE2E normally with early legitimate frames", async () => {
    const helloKeys = { sendKey: new Uint8Array(32), recvKey: new Uint8Array(32) }
    const e2eFrame = (bytes: number[]): { data: string } => ({
      data: JSON.stringify({ t: "e2e_handshake", d: Buffer.from(bytes).toString("base64") }),
    })

    const clientWs = fakeSocket()
    const clientSink = wrapWebSocket(clientWs)
    clientWs.fire("message", e2eFrame([1, 2, 3]))
    let derivedReply: Uint8Array | null = null
    const clientSinkE2E = await connectSinkE2E(
      clientSink,
      new Uint8Array([4, 5]),
      async reply => {
        derivedReply = reply
        return helloKeys
      },
      { timeoutMs: 500 },
    )
    expect(clientSinkE2E).not.toBeNull()
    expect(Array.from(derivedReply as unknown as Uint8Array)).toEqual([1, 2, 3])
    expect(clientWs.sent.some(s => JSON.parse(s).t === "e2e_handshake")).toBe(true)

    const hostWs = fakeSocket()
    const hostSink = wrapWebSocket(hostWs)
    hostWs.fire("message", e2eFrame([7, 8]))
    let offered: Uint8Array | null = null
    const accepted = await acceptSinkE2E(
      hostSink,
      async offer => {
        offered = offer
        return { reply: new Uint8Array([9]), keys: helloKeys }
      },
      { timeoutMs: 500 },
    )
    expect(accepted.e2e).toBe(true)
    expect(Array.from(offered as unknown as Uint8Array)).toEqual([7, 8])
    expect(
      hostWs.sent.some(s => {
        const frame = JSON.parse(s) as { t?: string; d?: string }
        return frame.t === "e2e_handshake" && frame.d === Buffer.from([9]).toString("base64")
      }),
    ).toBe(true)
  })

  it("rejects acceptSinkE2E with its normal error on an early close", async () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    ws.fire("close", { code: 1006, reason: "" })
    const err = await acceptSinkE2E(
      sink,
      async () => ({ reply: new Uint8Array([1]), keys: { sendKey: new Uint8Array(32), recvKey: new Uint8Array(32) } }),
      { timeoutMs: 200 },
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(E2eError)
    expect((err as E2eError).message).toContain("transport closed during e2e negotiation")
  })

  it("constructs a tunnel client/server on an early close or early frame without throwing", async () => {
    const helloFrame = {
      t: "hello",
      version: "agentproto/tunnel/v1",
      capabilities: { pty: false, wsForward: false, httpRequestChunks: true, httpResponseGzip: true },
      label: "test",
      daemon: { name: "agentproto", version: "test", platform: "test/test", nodeVersion: "test" },
    }

    const closedClientWs = fakeSocket()
    const closedClientSink = wrapWebSocket(closedClientWs)
    closedClientWs.fire("close", { code: 1006, reason: "" })
    const closedClient = createTunnelClient({ sink: closedClientSink, helloTimeoutMs: 500 })
    await expect(closedClient.ready()).rejects.toThrow("Tunnel closed before hello")
    await Promise.resolve()
    await closedClient.close()

    const earlyClientWs = fakeSocket()
    const earlyClientSink = wrapWebSocket(earlyClientWs)
    earlyClientWs.fire("message", { data: JSON.stringify(helloFrame) })
    const earlyClient = createTunnelClient({ sink: earlyClientSink, helloTimeoutMs: 500 })
    await expect(earlyClient.ready()).resolves.toMatchObject({ t: "hello", label: "test" })
    await earlyClient.close()

    const closedServerWs = fakeSocket()
    const closedServerSink = wrapWebSocket(closedServerWs)
    closedServerWs.fire("close", { code: 1006, reason: "" })
    let closedServer: ReturnType<typeof createTunnelServer> | null = null
    expect(() => {
      closedServer = createTunnelServer({ sink: closedServerSink, authorize: r => r, pty: false })
    }).not.toThrow()
    await Promise.resolve()
    await closedServer!.close()

    const earlyServerWs = fakeSocket()
    const earlyServerSink = wrapWebSocket(earlyServerWs)
    earlyServerWs.fire("message", { data: JSON.stringify({ t: "ping", nonce: "n1" }) })
    const earlyServer = createTunnelServer({ sink: earlyServerSink, authorize: r => r, pty: false })
    await Promise.resolve()
    expect(earlyServerWs.sent.some(s => JSON.parse(s).t === "pong")).toBe(true)
    await earlyServer.close()
  })
})

describe("wrapWebSocket close reasons", () => {
  it("reports the WebSocket code of a remote close", () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    const reasons: Array<string | undefined> = []
    sink.onClose(r => reasons.push(r))
    ws.fire("close", { code: 1006, reason: "" })
    expect(reasons).toEqual(["transport.closed (code=1006)"])
  })

  it("includes the peer's own reason when it gave one", () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    const reasons: Array<string | undefined> = []
    sink.onClose(r => reasons.push(r))
    ws.fire("close", { code: 1000, reason: "keepalive timeout" })
    expect(reasons).toEqual(['transport.closed (code=1000 reason="keepalive timeout")'])
  })

  it("keeps the local reason when this side closed the socket", () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    const reasons: Array<string | undefined> = []
    sink.onClose(r => reasons.push(r))
    sink.close("keepalive timeout")
    ws.fire("close", { code: 1000, reason: "keepalive timeout" })
    expect(ws.closedWith).toEqual([1000, "keepalive timeout"])
    expect(reasons).toEqual(["local: keepalive timeout"])
  })
})
