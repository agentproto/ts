/**
 * Direct tests for the helpers moved out of http-server.ts into
 * http-pty-websocket.ts and http-session-streams.ts, plus a check that
 * http-server.ts still re-exports the same public bindings.
 */
import { describe, it, expect } from "vitest"
import type { Duplex } from "node:stream"

import * as server from "../http/http-server.js"
import {
  PTY_WS_BACKPRESSURE_BYTES,
  clampPositiveInt,
  ptyClientAnswersQueries,
  rejectUpgrade,
  shouldDropPtyFrame,
} from "../http/http-pty-websocket.js"
import { clampInt, deliverRecordsExactlyOnce } from "../http/http-session-streams.js"

describe("http-server re-exports", () => {
  it("re-exports the moved public names unchanged", () => {
    expect(server.PTY_WS_BACKPRESSURE_BYTES).toBe(PTY_WS_BACKPRESSURE_BYTES)
    expect(server.shouldDropPtyFrame).toBe(shouldDropPtyFrame)
    expect(server.ptyClientAnswersQueries).toBe(ptyClientAnswersQueries)
    expect(server.deliverRecordsExactlyOnce).toBe(deliverRecordsExactlyOnce)
  })
})

describe("clampPositiveInt", () => {
  it("falls back on missing, non-numeric or non-positive input", () => {
    expect(clampPositiveInt(null, 80)).toBe(80)
    expect(clampPositiveInt("", 80)).toBe(80)
    expect(clampPositiveInt("abc", 80)).toBe(80)
    expect(clampPositiveInt("0", 80)).toBe(80)
    expect(clampPositiveInt("-5", 80)).toBe(80)
  })
  it("parses a positive integer", () => {
    expect(clampPositiveInt("120", 80)).toBe(120)
    expect(clampPositiveInt("42.9", 80)).toBe(42)
  })
})

describe("clampInt", () => {
  it("falls back on missing or non-numeric input", () => {
    expect(clampInt(null, 10, 1, 100)).toBe(10)
    expect(clampInt("", 10, 1, 100)).toBe(10)
    expect(clampInt("nope", 10, 1, 100)).toBe(10)
  })
  it("clamps to [min, max]", () => {
    expect(clampInt("0", 10, 1, 100)).toBe(1)
    expect(clampInt("500", 10, 1, 100)).toBe(100)
    expect(clampInt("50", 10, 1, 100)).toBe(50)
  })
})

describe("rejectUpgrade", () => {
  function fakeSocket(): { socket: Duplex; written: string[]; destroyed: () => boolean } {
    const written: string[] = []
    let destroyed = false
    const socket = {
      write(chunk: string) {
        written.push(chunk)
        return true
      },
      destroy() {
        destroyed = true
      },
    } as unknown as Duplex
    return { socket, written, destroyed: () => destroyed }
  }

  it("writes a JSON HTTP response and destroys the socket", () => {
    const { socket, written, destroyed } = fakeSocket()
    rejectUpgrade(socket, 404, "Not Found", "no such session")
    expect(written).toEqual([
      "HTTP/1.1 404 Not Found\r\n" +
        "Content-Type: application/json\r\n" +
        "Connection: close\r\n\r\n" +
        JSON.stringify({ error: "Not Found", message: "no such session" }) +
        "\n",
    ])
    expect(destroyed()).toBe(true)
  })

  it("omits message when none is given", () => {
    const { socket, written } = fakeSocket()
    rejectUpgrade(socket, 401, "Unauthorized")
    expect(written[0]?.endsWith(JSON.stringify({ error: "Unauthorized" }) + "\n")).toBe(true)
  })

  it("still destroys the socket when write throws", () => {
    let destroyed = false
    const socket = {
      write() {
        throw new Error("gone")
      },
      destroy() {
        destroyed = true
      },
    } as unknown as Duplex
    rejectUpgrade(socket, 500, "Internal Server Error")
    expect(destroyed).toBe(true)
  })
})
