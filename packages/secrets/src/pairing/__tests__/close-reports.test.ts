import { describe, expect, it } from "vitest"
import { generateIdentity } from "../../identity/core.js"
import { parseCloseReports, respondToHandshake, startClientHandshake, decodePairingHello, encodePairingMessage } from "../handshake.js"

describe("closeReports in the hello", () => {
  it("reach the daemon through the sealed hello", async () => {
    const identity = await generateIdentity()
    const started = await startClientHandshake({
      daemonX25519Pub: identity.x25519.pub,
      daemonEd25519Pub: identity.ed25519.pub,
      authToken: "tok",
      clientName: "c",
      closeReports: [{ at: "2026-12-15T21:20:00.000Z", ms: 180, source: "websocket", reason: "transport.closed (code=1006)", code: 1006, ctx: "worker" }],
    })
    const hello = decodePairingHello(encodePairingMessage(started.hello))
    const { session } = await respondToHandshake(hello, { identity, verifyAuthToken: t => t === "tok" })
    expect(session.closeReports).toEqual([
      { at: "2026-12-15T21:20:00.000Z", ms: 180, source: "websocket", reason: "transport.closed (code=1006)", code: 1006, ctx: "worker" },
    ])
  })

  it("are sanitized and bounded, and malformed entries are dropped", () => {
    const parsed = parseCloseReports([
      { at: "2026-12-15T21:20:00Z", source: "web socket!", reason: "line1\nFAKE [pairing] log line\u0007" + "x".repeat(500), ms: -5, code: 99999 },
      { at: "yesterday", source: "websocket", reason: "bad timestamp" },
      { at: "2026-12-15T21:20:00Z", source: "websocket" },
      "nope",
    ])
    expect(parsed).toHaveLength(1)
    expect(parsed[0]!.source).toBe("websocket")
    expect(parsed[0]!.reason).not.toMatch(/[\n\u0007]/)
    expect(parsed[0]!.reason.length).toBeLessThanOrEqual(160)
    expect(parsed[0]).not.toHaveProperty("ms")
    expect(parsed[0]).not.toHaveProperty("code")
    expect(parseCloseReports("x")).toEqual([])
    expect(parseCloseReports(Array.from({ length: 20 }, () => ({ at: "2026-12-15T21:20:00Z", source: "s", reason: "r" })))).toHaveLength(5)
  })
})
