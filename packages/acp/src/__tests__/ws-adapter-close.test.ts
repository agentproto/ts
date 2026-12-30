import { describe, expect, it } from "vitest"
import { wrapWebSocket, type WebSocketLike } from "../tunnel/ws-adapter.js"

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

  it("replays frames received before the first subscriber, in order, once", () => {
    const ws = fakeSocket()
    const sink = wrapWebSocket(ws)
    ws.fire("message", message("a"))
    ws.fire("message", message("b"))

    const first: string[] = []
    sink.onFrame(f => first.push((f as { nonce: string }).nonce))
    expect(first).toEqual(["a", "b"])

    const second: string[] = []
    sink.onFrame(f => second.push((f as { nonce: string }).nonce))
    ws.fire("message", message("c"))
    expect(first).toEqual(["a", "b", "c"])
    expect(second).toEqual(["c"])
  })

  it("still reports a close or error that happened before the first subscriber", () => {
    const closed = fakeSocket()
    const sinkClosed = wrapWebSocket(closed)
    closed.fire("close", { code: 1006, reason: "" })
    const reasons: Array<string | undefined> = []
    sinkClosed.onClose(r => reasons.push(r))
    expect(reasons).toEqual(["transport.closed (code=1006)"])

    const errored = fakeSocket()
    const sinkErrored = wrapWebSocket(errored)
    errored.fire("error", { message: "boom" })
    const errorReasons: Array<string | undefined> = []
    sinkErrored.onClose(r => errorReasons.push(r))
    expect(errorReasons).toEqual(["boom"])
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
