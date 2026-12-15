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
