import { describe, expect, it } from "vitest"
import type { CdpConnection, CdpEnvelope, CdpEnvelopeListener } from "../cdp.js"
import { ChromeCdpDriver } from "../driver.js"

function fakeConn(): { conn: CdpConnection; emit: (e: CdpEnvelope) => void } {
  let listener: CdpEnvelopeListener = () => {}
  const conn = { onEvent: (l: CdpEnvelopeListener) => ((listener = l), () => {}) } as unknown as CdpConnection
  return { conn, emit: (e) => listener(e) }
}

describe("CDP event parsing at the boundary", () => {
  it("tracks a well-formed request and ignores malformed events without throwing", async () => {
    const { conn, emit } = fakeConn()
    const driver = new ChromeCdpDriver(conn, "t1", "s1")
    const ev = (method: string, params: unknown): CdpEnvelope => ({ method, params, sessionId: "s1" })
    expect(() => {
      emit(ev("Network.requestWillBeSent", { requestId: "bad" }))
      emit(ev("Network.requestWillBeSent", undefined))
      emit(ev("Network.responseReceived", { requestId: "r1", response: null }))
      emit(ev("Network.loadingFinished", { requestId: 3 }))
      emit(ev("Page.frameNavigated", {}))
    }).not.toThrow()
    emit(ev("Network.requestWillBeSent", {
      requestId: "r1",
      request: { url: "http://x/", method: "GET", headers: {} },
      timestamp: 1,
      wallTime: 2,
    }))
    const list = await driver.listRequests()
    expect(list.map((r) => r.requestId)).toEqual(["r1"])
  })

  it("applies well-formed response, loading and navigation events", async () => {
    const { conn, emit } = fakeConn()
    const driver = new ChromeCdpDriver(conn, "t1", "s1")
    const ev = (method: string, params: unknown): CdpEnvelope => ({ method, params, sessionId: "s1" })
    emit(ev("Network.requestWillBeSent", {
      requestId: "r1",
      loaderId: "L1",
      request: { url: "http://x/", method: "GET", headers: {} },
      timestamp: 1,
      wallTime: 2,
    }))
    emit(ev("Network.responseReceived", { requestId: "r1", response: { status: 200, headers: { a: "b" } } }))
    emit(ev("Network.loadingFinished", { requestId: "r1", timestamp: 2 }))
    emit(ev("Page.frameNavigated", { frame: { loaderId: "L2", url: "http://x/next" } }))
    const [r] = await driver.listRequests()
    expect(r?.status).toBe(200)
    expect(r?.statusText).toBe("")
    expect(r?.responseHeaders).toEqual({ a: "b" })
    expect(r?.completedAt).toBeDefined()
    expect(r?.hasResponseBody).toBe(false)
    expect(driver.target.url).toBe("http://x/next")
  })
})
