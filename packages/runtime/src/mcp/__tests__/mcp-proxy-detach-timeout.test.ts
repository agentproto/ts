/**
 * Imported calls and tool-call detach (design 3.3): inside a detach context the
 * proxy raises the SDK's 60 s default and hands the call the wrapper's abort
 * signal; outside one the call keeps its exact one-argument shape.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server } from "node:http"
import { AddressInfo } from "node:net"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"

import { McpProxyRegistry } from "../proxy.js"
import { DETACHABLE_CALL_TIMEOUT_MS, runWithDetachMode } from "../../tool-jobs/detach-context.js"
import type { DiscoveredMcp } from "../discovery.js"

let upstream: Server | undefined
let home: string
const realHome = process.env.HOME
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ap-detach-timeout-"))
  mkdirSync(join(home, ".agentproto"), { recursive: true })
  process.env.HOME = home
})
afterEach(() => {
  vi.restoreAllMocks()
  upstream?.close()
  upstream = undefined
  process.env.HOME = realHome
  rmSync(home, { recursive: true, force: true })
})

async function setup(extra: Record<string, unknown> = {}) {
  upstream = createServer(async (req, res) => {
    const server = new McpServer({ name: "fake-upstream", version: "0" })
    server.tool("ping", "ping", { x: z.string().optional() }, async () => ({ content: [{ type: "text", text: "pong" }] }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on("close", () => void transport.close())
    await server.connect(transport)
    let body = ""
    for await (const c of req) body += c
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined)
  })
  await new Promise<void>(r => upstream!.listen(0, "127.0.0.1", r))
  const port = (upstream.address() as AddressInfo).port
  const snapshot: DiscoveredMcp = {
    id: "manual:cli:fake",
    name: "fake",
    source: "workspace",
    scope: "cli",
    type: "http",
    url: `http://127.0.0.1:${port}/`,
  }
  writeFileSync(
    join(home, ".agentproto", "imported-mcps.json"),
    JSON.stringify({ version: 1, imports: [{ id: snapshot.id, alias: "fake", addedAt: "", snapshot, ...extra }] }),
  )
  return new McpProxyRegistry()
}

describe("McpProxyRegistry.callTool under tool-call detach", () => {
  it("keeps the one-argument call shape outside a detach context", async () => {
    const registry = await setup()
    const spy = vi.spyOn(Client.prototype, "callTool")
    expect((await registry.callTool("fake", "ping", {})).ok).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]).toHaveLength(1)
  })

  it("raises the timeout and passes the wrapper's signal inside a detach context", async () => {
    const registry = await setup()
    const spy = vi.spyOn(Client.prototype, "callTool")
    const ctl = new AbortController()
    const out = await runWithDetachMode({ mode: "auto", signal: ctl.signal }, () => registry.callTool("fake", "ping", {}))
    expect(out.ok).toBe(true)
    const opts = spy.mock.calls[0]![2] as { timeout: number; signal: AbortSignal; resetTimeoutOnProgress: boolean }
    expect(opts.timeout).toBe(DETACHABLE_CALL_TIMEOUT_MS)
    expect(opts.signal).toBe(ctl.signal)
    expect(opts.resetTimeoutOnProgress).toBe(true)
  })

  it("an import's own callTimeoutMs still wins inside a detach context", async () => {
    const registry = await setup({ callTimeoutMs: 5000 })
    const spy = vi.spyOn(Client.prototype, "callTool")
    await runWithDetachMode({ mode: "always", signal: new AbortController().signal }, () => registry.callTool("fake", "ping", {}))
    expect((spy.mock.calls[0]![2] as { timeout: number }).timeout).toBe(5000)
  })
})
