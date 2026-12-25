/**
 * What a relayed `browser_*` tool answers when the Bureau call fails: an error
 * THROWN by the Bureau tool (a JSON-RPC error reply) is Bureau's own answer and
 * passes unchanged; "unavailable" is only for a Bureau that cannot be reached.
 * Runs the real registry against a local fake MCP server over HTTP.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server as HttpServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js"

import { McpProxyRegistry } from "../../mcp/proxy.js"
import { callBureauExtractText, callBureauScroll, callProxiedBrowserTool } from "../proxy.js"

const UPSTREAM_TOOLS = ["browser_click", "browser_get_dom", "browser_evaluate"]

let upstream: HttpServer | undefined
let registry: McpProxyRegistry
let home: string
const realHome = process.env.HOME

beforeEach(() => {
  // `imported-mcps.json` is read under HOME: point it at a scratch dir.
  home = mkdtempSync(join(tmpdir(), "ap-bureau-error-"))
  mkdirSync(join(home, ".agentproto"), { recursive: true })
  process.env.HOME = home
  registry = new McpProxyRegistry()
})

afterEach(async () => {
  await registry.closeAll()
  stopUpstream()
  process.env.HOME = realHome
  rmSync(home, { recursive: true, force: true })
})

function stopUpstream() {
  upstream?.closeAllConnections()
  upstream?.close()
  upstream = undefined
}

/** Import a fake Bureau whose every tool call runs `onCall`. */
async function startBureau(
  onCall: () => Promise<CallToolResult>,
  entry: Record<string, unknown> = {},
) {
  upstream = createServer(async (req, res) => {
    const server = new Server({ name: "fake-bureau", version: "0" }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: UPSTREAM_TOOLS.map(name => ({ name, inputSchema: { type: "object" as const } })),
    }))
    server.setRequestHandler(CallToolRequestSchema, onCall)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on("close", () => void transport.close())
    await server.connect(transport)
    let body = ""
    for await (const chunk of req) body += chunk
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined)
  })
  await new Promise<void>(resolve => upstream!.listen(0, "127.0.0.1", resolve))
  const { port } = upstream.address() as AddressInfo
  const id = "manual:cli:bureau"
  const snapshot = {
    id,
    name: "bureau",
    source: "workspace",
    scope: "cli",
    type: "http",
    url: `http://127.0.0.1:${port}/`,
  }
  writeFileSync(
    join(home, ".agentproto", "imported-mcps.json"),
    JSON.stringify({ version: 1, imports: [{ id, alias: "bureau", snapshot, ...entry }] }),
  )
}

const throws = (message: string, code?: number) => async (): Promise<CallToolResult> => {
  throw Object.assign(new Error(message), code === undefined ? {} : { code })
}

const click = () =>
  callProxiedBrowserTool({
    proxy: registry,
    alias: "bureau",
    toolName: "browser_click",
    toolInput: { selector: "#a" },
  })

const errorText = (text: string) => ({ content: [{ type: "text", text }], isError: true })

describe("an error thrown by a Bureau tool", () => {
  it.each(["browser:target_hidden", "browser:account_required", "browser:download_failed"])(
    "passes unchanged: %s",
    async code => {
      await startBureau(throws(code))
      expect(await click()).toEqual(errorText(`MCP error -32603: ${code}`))
    },
  )

  it("passes unchanged when Bureau picks a code the MCP client also uses itself", async () => {
    await startBureau(throws("browser:target_hidden", -32000))
    expect(await click()).toEqual(errorText("MCP error -32000: browser:target_hidden"))
  })

  it("passes unchanged through the relays adapted on the daemon side", async () => {
    await startBureau(throws("browser:target_hidden"))
    const input = { proxy: registry, alias: "bureau", toolInput: {} }
    const expected = errorText("MCP error -32603: browser:target_hidden")
    expect(await callBureauExtractText(input)).toEqual(expected)
    expect(await callBureauScroll(input)).toEqual(expected)
  })

  it("does not call a slow tool unavailable", async () => {
    await startBureau(() => new Promise(() => {}), { callTimeoutMs: 100 })
    expect(await click()).toEqual(errorText("MCP error -32001: Request timed out"))
  })
})

describe("a call the daemon itself refuses", () => {
  it("answers the allowTools refusal, not unavailable", async () => {
    await startBureau(throws("never reached"), { allowTools: ["browser_get_dom"] })
    expect(await click()).toEqual(
      errorText('tool "browser_click" is not available on import "bureau" (not in its allowTools)'),
    )
  })

  it("answers the call guard's reason, not unavailable", async () => {
    await startBureau(throws("never reached"))
    registry.setCallGuard(async () => ({ allow: false, reason: "denied by policy" }))
    expect(await click()).toEqual(errorText("denied by policy"))
  })
})

describe("a Bureau that cannot be reached is unavailable", () => {
  const unavailable = /^browser_click: Bureau \(imported MCP "bureau"\) is unavailable: /

  it("when it refuses the first connection", async () => {
    await startBureau(throws("never reached"))
    stopUpstream()
    const res = await click()
    expect(res.isError).toBe(true)
    expect((res.content[0] as { text: string }).text).toMatch(unavailable)
  })

  it("when the connection is cut during the call", async () => {
    await startBureau(async () => {
      stopUpstream()
      return { content: [] }
    })
    const res = await click()
    expect(res.isError).toBe(true)
    expect((res.content[0] as { text: string }).text).toMatch(unavailable)
  })

  it("when the MCP client reports the connection closed", async () => {
    await startBureau(async () => {
      // Closing the client rejects the pending call with the SDK's own error.
      void registry.closeAll()
      return new Promise(() => {})
    })
    const res = await click()
    expect((res.content[0] as { text: string }).text).toMatch(unavailable)
    expect((res.content[0] as { text: string }).text).toContain("Connection closed")
  })
})
