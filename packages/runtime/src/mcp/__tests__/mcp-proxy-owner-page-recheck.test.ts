/**
 * An imported call made for the owner's page reads access again right before it is sent upstream, after the guard, the connection and any tool
 * refresh; a call with no such context is sent as it always was.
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

describe("McpProxyRegistry.callTool for the owner's page", () => {
  it("stops a call whose access is withdrawn while the connection is made, and sends nothing", async () => {
    const registry = await setup()
    let withdrawn = false
    const connect = (registry as unknown as { connectIfNeeded: (id: string) => Promise<unknown> }).connectIfNeeded.bind(registry)
    vi.spyOn(registry as unknown as { connectIfNeeded: (id: string) => Promise<unknown> }, "connectIfNeeded").mockImplementation(async id => {
      const handle = await connect(id)
      withdrawn = true
      return handle
    })
    const spy = vi.spyOn(Client.prototype, "callTool")
    const recheck = vi.fn(async () => { if (withdrawn) throw new Error("access withdrawn") })
    await expect(registry.callTool("fake", "ping", {}, { ownerOpening: "owner-opening:42", recheck })).rejects.toThrow("access withdrawn")
    expect(recheck).toHaveBeenCalledTimes(1)
    expect(spy).not.toHaveBeenCalled()
  })

  it("sends a call that is still allowed, and shows the guard none of the page's seams", async () => {
    const registry = await setup()
    const seen: unknown[] = []
    registry.setCallGuard(async call => { seen.push(call.context); return { allow: true } })
    const out = await registry.callTool("fake", "ping", {}, { ownerOpening: "owner-opening:42", recheck: async () => undefined, signal: new AbortController().signal })
    expect(out.ok).toBe(true)
    expect(seen).toEqual([{ ownerOpening: "owner-opening:42" }])
  })
})
