import { describe, expect, it } from "vitest"
import { wrapWebSocket, type WebSocketLike } from "../tunnel/ws-adapter.js"
import { E2eError } from "../tunnel/e2e.js"
import { connectSinkE2E } from "../tunnel/tunnel-e2e.js"

function fakeSocket() {
  const handlers: Record<string, Array<(ev: never) => void>> = {}
  const ws = {
    readyState: 1,
    send() {},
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

    const cancelled = fakeSocket()
    const sinkCancelled = wrapWebSocket(cancelled)
    cancelled.fire("message", message("a"))
    const none: string[] = []
    const offCancelled = sinkCancelled.onFrame(f => none.push((f as { nonce: string }).nonce))
    offCancelled()
    await Promise.resolve()
    expect(none).toEqual([])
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
    expect(events).toEqual([])
    await Promise.resolve()
    expect(events).toEqual(["frame:a", "frame:b", "close:transport.closed (code=1006)"])
    await Promise.resolve()
    expect(closes).toBe(1)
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

  it("discards early frames past the bounds without closing the shared socket", () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    const reasons: Array<string | undefined> = []
    sink.onClose(r => reasons.push(r))
    ws.fire("message", message("a"))
    ws.fire("message", message("b"))
    ws.fire("message", message("c"))
    expect(ws.closedWith).toBeUndefined()
    expect(reasons).toEqual([])
    expect(sink.isOpen).toBe(true)
    const got: string[] = []
    sink.onFrame(f => got.push((f as { nonce: string }).nonce))
    expect(got).toEqual([])
    ws.fire("message", message("live"))
    expect(got).toEqual(["live"])
    expect(sink.isOpen).toBe(true)

    const big = fakeSocket()
    const bigSink = wrapWebSocket(big)
    big.fire("message", { data: JSON.stringify({ t: "e2e", n: 1, d: "a".repeat(9 * 1024) }) })
    expect(big.closedWith).toBeUndefined()
    expect(bigSink.isOpen).toBe(true)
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
