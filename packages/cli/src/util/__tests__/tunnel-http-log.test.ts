/**
 * The daemon's `[tunnel-http]` access log keeps the requests that help a
 * diagnosis (failures, slow or cut-short requests, writes) and drops the pair
 * page's quiet polls, unless `AGENTPROTO_TUNNEL_HTTP_LOG=all` asks for them.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import type { TunnelHttpLogEntry } from "@agentproto/acp/tunnel"
import type { GatewayHandle } from "@agentproto/runtime"
import { TUNNEL_HTTP_LOG_ENV, TUNNEL_HTTP_SLOW_MS, buildDaemonTunnelServerOptions, tunnelHttpLogLine } from "../tunnel-serve.js"

const poll: TunnelHttpLogEntry = { method: "GET", path: "/permissions", status: 200, bytes: 18, durationMs: 1, early: false }

describe("tunnelHttpLogLine", () => {
  it("drops a fast GET that succeeded", () => {
    expect(tunnelHttpLogLine(poll, {})).toBeUndefined()
    expect(tunnelHttpLogLine({ ...poll, path: "/sessions", status: 304 }, {})).toBeUndefined()
  })

  it("keeps a failed, slow, cut-short or unanswered GET", () => {
    expect(tunnelHttpLogLine({ ...poll, status: 404 }, {})).toBe("[tunnel-http] GET /permissions status=404 bytes=18 ms=1 early=no")
    expect(tunnelHttpLogLine({ ...poll, durationMs: TUNNEL_HTTP_SLOW_MS }, {})).toBe(
      `[tunnel-http] GET /permissions status=200 bytes=18 ms=${TUNNEL_HTTP_SLOW_MS} early=no`,
    )
    expect(tunnelHttpLogLine({ ...poll, early: true }, {})).toBe("[tunnel-http] GET /permissions status=200 bytes=18 ms=1 early=yes")
    expect(tunnelHttpLogLine({ ...poll, status: 0 }, {})).toBe("[tunnel-http] GET /permissions status=0 bytes=18 ms=1 early=no")
  })

  it("keeps every non-GET, a fast success included", () => {
    expect(tunnelHttpLogLine({ ...poll, method: "POST", path: "/mcp" }, {})).toBe("[tunnel-http] POST /mcp status=200 bytes=18 ms=1 early=no")
  })

  it("logs the quiet GETs too when the debug option asks for all", () => {
    expect(tunnelHttpLogLine(poll, { [TUNNEL_HTTP_LOG_ENV]: "all" })).toBe("[tunnel-http] GET /permissions status=200 bytes=18 ms=1 early=no")
  })
})

describe("daemon tunnel onHttpLog", () => {
  afterEach(() => vi.restoreAllMocks())

  it("writes no line for a poll and one line for a failure", () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {})
    const gateway = { url: "http://127.0.0.1:1", token: "unused" } as unknown as GatewayHandle
    const { onHttpLog } = buildDaemonTunnelServerOptions({ gateway, label: "test", spawnPty: null })
    onHttpLog?.(poll)
    onHttpLog?.({ ...poll, path: "/sessions" })
    onHttpLog?.({ ...poll, status: 502 })
    expect(logged.mock.calls).toEqual([["[tunnel-http] GET /permissions status=502 bytes=18 ms=1 early=no"]])
  })
})
