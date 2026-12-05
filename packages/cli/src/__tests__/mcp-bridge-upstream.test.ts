/**
 * Direct tests for the daemon side of `agentproto mcp-bridge`
 * (`commands/mcp-bridge-upstream.ts`), the request-local forwarder
 * (`commands/mcp-bridge-call.ts`) and the `agentproto rendezvous` re-export
 * (`commands/rendezvous.ts`). Messages are read off the code.
 */
import { describe, it, expect, vi } from "vitest"
import { McpError } from "@modelcontextprotocol/sdk/types.js"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"

vi.mock("@agentproto/rendezvous/cli", () => ({ runRendezvousCli: vi.fn(async () => 7) }))

import {
  DaemonUpstream,
  NOT_READY_ERROR,
  READY_TIMEOUT_MS,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  readyTimeoutMs,
} from "../commands/mcp-bridge-upstream.js"
import { forwardBridgeTool } from "../commands/mcp-bridge-call.js"
import { runRendezvous } from "../commands/rendezvous.js"
import { runRendezvousCli } from "@agentproto/rendezvous/cli"

describe("readyTimeoutMs", () => {
  it("defaults to READY_TIMEOUT_MS and accepts a positive integer override", () => {
    expect(READY_TIMEOUT_MS).toBe(120_000)
    expect(RECONNECT_BASE_MS).toBe(500)
    expect(RECONNECT_MAX_MS).toBe(10_000)
    expect(readyTimeoutMs({})).toBe(120_000)
    expect(readyTimeoutMs({ AGENTPROTO_MCP_READY_TIMEOUT_MS: "5000" })).toBe(5000)
  })

  it("ignores empty, zero, negative and non-numeric values", () => {
    expect(readyTimeoutMs({ AGENTPROTO_MCP_READY_TIMEOUT_MS: "" })).toBe(120_000)
    expect(readyTimeoutMs({ AGENTPROTO_MCP_READY_TIMEOUT_MS: "0" })).toBe(120_000)
    expect(readyTimeoutMs({ AGENTPROTO_MCP_READY_TIMEOUT_MS: "-3" })).toBe(120_000)
    expect(readyTimeoutMs({ AGENTPROTO_MCP_READY_TIMEOUT_MS: "soon" })).toBe(120_000)
  })
})

describe("DaemonUpstream", () => {
  it("withClient fails with a clear MCP error when the daemon never connects", async () => {
    const up = new DaemonUpstream("http://127.0.0.1:1/mcp", "http://127.0.0.1:1", {}, 20, () => {})
    const fn = vi.fn()
    const p = up.withClient(fn)
    await expect(p).rejects.toBeInstanceOf(McpError)
    await expect(up.withClient(fn)).rejects.toThrow(
      `${NOT_READY_ERROR} (waited 20ms for http://127.0.0.1:1). Is the daemon running? Start it: agentproto serve`,
    )
    expect(fn).not.toHaveBeenCalled()
  })

  it("probeOnce returns false and logs the hint when nothing listens", async () => {
    const lines: string[] = []
    const up = new DaemonUpstream("http://127.0.0.1:1/mcp", "daemon-url", {}, 20, l => lines.push(l))
    expect(await up.probeOnce()).toBe(false)
    // The transport may also log its own error line first; the probe's
    // verdict is the "failed to connect" line.
    const verdict = lines.find(l => l.startsWith("agentproto mcp-bridge: failed to connect to daemon at daemon-url, "))
    expect(verdict).toBeDefined()
    expect(verdict!.endsWith("Is the daemon running? Start it: agentproto serve")).toBe(true)
  })
})

describe("forwardBridgeTool", () => {
  it("uses the root client when no caller identity applies", async () => {
    const callTool = vi.fn(async () => ({ content: [] }))
    const root = { callTool } as unknown as Client
    const params = { name: "session_list", arguments: { a: 1 } }
    await forwardBridgeTool(root, "http://127.0.0.1:18790/mcp", params)
    expect(callTool).toHaveBeenCalledWith(params)
  })

  it("stamps origin on agent_start when the host is named", async () => {
    const callTool = vi.fn(async () => ({ content: [] }))
    const root = { callTool } as unknown as Client
    await forwardBridgeTool(root, "http://127.0.0.1:18790/mcp", { name: "agent_start", arguments: {} }, "cursor")
    expect(callTool).toHaveBeenCalledWith({ name: "agent_start", arguments: { origin: "cursor" } })
  })
})

describe("runRendezvous", () => {
  it("passes argv straight to the rendezvous CLI and returns its code", async () => {
    expect(await runRendezvous(["serve", "--port", "9"])).toBe(7)
    expect(vi.mocked(runRendezvousCli)).toHaveBeenCalledWith(["serve", "--port", "9"])
  })
})
