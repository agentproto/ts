/**
 * McpAppsHostService against a REAL in-process MCP server (streamable HTTP
 * on 127.0.0.1) whose UI tools come from `registerMcpApps` with real
 * `@agentproto/apps` panels, plus one app-only tool. Covers the UI index,
 * `ui_read` refusal, the `tool_call` allowlist + event record, the negative
 * cache, status mapping and config-keyed pooling.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { makeSessionsPanelApp, makeWorkBoardApp } from "@agentproto/apps"
import { registerUiResource } from "@agentproto/mcp-server"
import { registerMcpApps } from "../apps-adapter.js"
import { McpClientPool, openMcpClient, MCP_APPS_CLIENT_CAPABILITIES, type McpConnectionConfig } from "../client-pool.js"
import {
  McpAppsHostService,
  classifyMcpError,
  type McpAppToolCallRecord,
  type McpAppUi,
  type McpAppUiReadError,
} from "../apps-host.js"
import type { ResolvedMcpServer } from "../app-resolve.js"

let httpServer: Server
let baseUrl: string
/** Extra tool registered on the next connect — proves a reconnect re-lists. */
let extraUiTool = false
/** Adds UI tools whose resources carry malformed `_meta.ui.csp`. */
let malformedCspTools = false
/** Splits `tools/list` over two pages (a real `nextCursor` round trip). */
let paginatedTools = false
const upstreamCalls: string[] = []

function buildFixtureServer(): McpServer {
  const server = new McpServer({ name: "fixture", version: "1.0.0" })
  registerMcpApps(server, [
    makeSessionsPanelApp({ listSessions: () => [] }),
    makeWorkBoardApp({ listTasks: () => ({ tasks: [] }) as never }),
  ])
  // App-only tool: callable by the iframe, hidden from the model, no UI.
  server.registerTool(
    "board_refresh",
    { description: "refresh", _meta: { ui: { visibility: ["app"] } } },
    async () => {
      upstreamCalls.push("board_refresh")
      return { content: [{ type: "text", text: "refreshed" }] }
    }
  )
  // No `_meta` at all: per the MCP Apps spec, the default visibility is
  // `["model", "app"]`, so this is callable by both — not model-only.
  server.registerTool("plain_tool", { description: "no _meta, default visibility" }, async () => {
    upstreamCalls.push("plain_tool")
    return { content: [{ type: "text", text: "plain" }] }
  })
  // Explicit `visibility: ["model"]`: the one shape that excludes "app".
  server.registerTool(
    "admin_delete_all",
    { description: "model-only, must never be reachable from an app", _meta: { ui: { visibility: ["model"] } } },
    async () => {
      upstreamCalls.push("admin_delete_all")
      return { content: [{ type: "text", text: "deleted" }] }
    }
  )
  // A ui:// resource that exists on the server but no tool declares.
  registerUiResource(server, { name: "hidden", uri: "ui://hidden/view", html: "<html>secret</html>" })
  if (malformedCspTools) {
    const badCsp = {
      // string, not an array
      connectDomains: "https://x.example",
      // mixed array: only the string survives
      resourceDomains: ["https://ok.example", 42, null, { d: "x" }],
      // number
      frameDomains: 7,
      baseUriDomains: ["https://base.example"],
    }
    const noValidList = { connectDomains: "https://x.example", frameDomains: 7, resourceDomains: 3 }
    for (const [name, csp] of [["bad_csp", badCsp], ["no_valid_csp", noValidList]] as const) {
      const uri = `ui://${name}/view`
      server.registerResource(name, uri, { mimeType: "text/html;profile=mcp-app" }, async () => ({
        contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<html></html>", _meta: { ui: { csp } } }],
      }))
      server.registerTool(
        name,
        { description: name, _meta: { ui: { resourceUri: uri } } },
        async () => ({ content: [{ type: "text", text: "{}" }] })
      )
    }
  }
  if (extraUiTool) {
    registerUiResource(server, { name: "late", uri: "ui://late/view", html: "<html>late</html>" })
    server.registerTool(
      "late_panel",
      { description: "late", _meta: { ui: { resourceUri: "ui://late/view" } } },
      async () => ({ content: [{ type: "text", text: "{}" }] })
    )
  }
  if (paginatedTools) {
    // Real handlers, so tools/call works normally — only tools/list below
    // is artificially split into two pages via `nextCursor`.
    server.registerTool("page1_tool", { description: "page 1" }, async () => {
      upstreamCalls.push("page1_tool")
      return { content: [{ type: "text", text: "page1" }] }
    })
    server.registerTool("page2_tool", { description: "page 2" }, async () => {
      upstreamCalls.push("page2_tool")
      return { content: [{ type: "text", text: "page2" }] }
    })
    server.server.setRequestHandler(ListToolsRequestSchema, request => {
      const cursor = request.params?.cursor
      if (cursor === undefined) {
        return { tools: [{ name: "page1_tool", inputSchema: { type: "object" } }], nextCursor: "page2" }
      }
      if (cursor === "page2") {
        return { tools: [{ name: "page2_tool", inputSchema: { type: "object" } }] }
      }
      return { tools: [] }
    })
  }
  return server
}

beforeAll(async () => {
  httpServer = createServer(async (req, res) => {
    if (req.url?.startsWith("/unauth")) {
      res.writeHead(401, { "www-authenticate": 'Bearer realm="fixture"' })
      res.end("unauthorized")
      return
    }
    if (req.url?.startsWith("/forbidden")) {
      const body = req.url.startsWith("/forbidden-body") ? "forbidden" : undefined
      res.writeHead(403, body ? { "content-type": "text/plain" } : {})
      res.end(body)
      return
    }
    const server = buildFixtureServer()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on("close", () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve))
  baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => httpServer.close(() => resolve()))
})

const pools: McpClientPool[] = []
afterEach(async () => {
  extraUiTool = false
  malformedCspTools = false
  paginatedTools = false
  upstreamCalls.length = 0
  await Promise.all(pools.splice(0).map(p => p.closeAll()))
})

function fixtureConfig(path = "/mcp"): McpConnectionConfig {
  return { type: "http", url: `${baseUrl}${path}` }
}

function makeHost(opts: {
  resolve?: (sessionId: string, alias: string) => Promise<ResolvedMcpServer | null | undefined>
  lookupToolCallName?: (sessionId: string, toolCallId: string) => Promise<string | undefined>
  now?: () => number
  countConnects?: { n: number }
} = {}) {
  const records: Array<{ sessionId: string } & McpAppToolCallRecord> = []
  const pool = new McpClientPool(async (config, label) => {
    if (opts.countConnects) opts.countConnects.n += 1
    return openMcpClient(config, { label, capabilities: MCP_APPS_CLIENT_CAPABILITIES })
  })
  pools.push(pool)
  const resolveCalls: string[] = []
  const host = new McpAppsHostService({
    pool,
    // No allow-list and no guard: the imports here are only status fixtures.
    imports: { authorizeImport: async () => ({ allow: true }), importFilter: async () => () => true, governingImports: async () => [], importState: async () => undefined },
    resolve: async (sessionId, alias) => {
      resolveCalls.push(`${sessionId}/${alias}`)
      if (opts.resolve) return opts.resolve(sessionId, alias)
      return { alias, source: "session", origin: `session:${sessionId}`, config: fixtureConfig() }
    },
    recordToolCall: (sessionId, record) => records.push({ sessionId, ...record }),
    ...(opts.lookupToolCallName ? { lookupToolCallName: opts.lookupToolCallName } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  })
  return { host, pool, records, resolveCalls }
}

function text(result: CallToolResult): string {
  const first = result.content[0]
  return first && first.type === "text" ? first.text : ""
}

describe("McpAppsHostService.uiIndex", () => {
  it("lists registerMcpApps UI tools + app-only tools from a live server", async () => {
    const { host } = makeHost()
    const index = await host.uiIndex("s1", "fixture")
    expect(index.status).toBe("ok")
    expect(index.source).toBe("session")
    expect(index.error).toBeUndefined()
    expect(index.tools.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "agentproto_sessions", resourceUri: "ui://agentproto_sessions/view", appOnly: false },
      { name: "agentproto_work_board", resourceUri: "ui://agentproto_work_board/view", appOnly: false },
    ])
    expect(index.appOnlyTools).toEqual(["board_refresh"])
  })

  it("shares one pooled client across sessions that resolve to the same config", async () => {
    const connects = { n: 0 }
    const { host, pool } = makeHost({ countConnects: connects })
    await host.uiIndex("s1", "fixture")
    await host.uiIndex("s2", "fixture")
    expect(pool.size).toBe(1)
    expect(connects.n).toBe(1)
  })

  it("rebuilds the index after a reconnect", async () => {
    const { host, pool } = makeHost()
    const before = await host.uiIndex("s1", "fixture")
    expect(before.tools.map(t => t.name)).not.toContain("late_panel")
    extraUiTool = true
    await pool.get(fixtureConfig(), "x").reset()
    const after = await host.uiIndex("s1", "fixture")
    expect(after.tools.map(t => t.name)).toContain("late_panel")
  })

  it("collects every tools/list page, not just the first", async () => {
    paginatedTools = true
    const { host } = makeHost()
    const index = await host.uiIndex("s1", "fixture")
    expect(index.status).toBe("ok")
    expect(index.allToolNames).toEqual(expect.arrayContaining(["page1_tool", "page2_tool"]))
  })
})

describe("McpAppsHostService status mapping", () => {
  it("unresolved: no config for the alias, and unknown session", async () => {
    const { host } = makeHost({
      resolve: async sessionId => (sessionId === "gone" ? undefined : null),
    })
    const none = await host.uiIndex("s1", "nope")
    expect(none).toMatchObject({ server: "nope", status: "unresolved", tools: [], appOnlyTools: [] })
    expect(none.error).toMatch(/no MCP server named "nope"/)
    const gone = await host.uiIndex("gone", "fixture")
    expect(gone.status).toBe("unresolved")
    expect(gone.error).toMatch(/unknown session/)
  })

  it("auth_required: the server answers 401", async () => {
    const { host } = makeHost({
      resolve: async alias => ({ alias, source: "user", origin: "x", config: fixtureConfig("/unauth") }),
    })
    const index = await host.uiIndex("s1", "locked")
    expect(index).toMatchObject({ status: "auth_required", source: "user", tools: [] })
  })

  it("auth_required on an imported server carries the alias and the action sentence", async () => {
    const { host } = makeHost({
      resolve: async alias => ({ alias, source: "imported", origin: "x", config: fixtureConfig("/unauth") }),
    })
    const index = await host.uiIndex("s1", "locked")
    expect(index.status).toBe("auth_required")
    expect(index.authRequired).toMatchObject({ alias: "locked" })
    expect(index.authRequired!.action).toMatch(/Ask the person to connect "locked".*mcp_login_start/)
    const read = await host.readUi("s1", "locked", "ui://x")
    expect(read).toMatchObject({ status: "auth_required", authRequired: { alias: "locked" } })
    // A server the session got from its own config is not an import: nothing to start.
    const own = makeHost({
      resolve: async alias => ({ alias, source: "user", origin: "x", config: fixtureConfig("/unauth") }),
    })
    expect((await own.host.uiIndex("s1", "locked")).authRequired).toBeUndefined()
  })

  it("unreachable: nothing listens, or the config can't open a transport", async () => {
    const closed = createServer()
    await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>(resolve => closed.close(() => resolve()))
    const { host } = makeHost({
      resolve: async (_s, alias) =>
        alias === "dead"
          ? { alias, source: "imported", origin: "x", config: { type: "http", url: `http://127.0.0.1:${port}/mcp` } }
          : { alias, source: "project", origin: "x", config: { type: "unknown" } },
    })
    expect((await host.uiIndex("s1", "dead")).status).toBe("unreachable")
    const bad = await host.uiIndex("s1", "weird")
    expect(bad.status).toBe("unreachable")
    expect(bad.error).toMatch(/unsupported transport type "unknown"/)
  })

  it("refused: a 403 is reachable and action-refused, not auth_required or unreachable", async () => {
    for (const path of ["/forbidden", "/forbidden-body"]) {
      const { host } = makeHost({
        resolve: async alias => ({ alias, source: "imported", origin: "x", config: fixtureConfig(path) }),
      })
      const index = await host.uiIndex("s1", "limited")
      expect(index.status).toBe("refused")
      expect(index.status).not.toBe("auth_required")
      expect(index.status).not.toBe("unreachable")
      expect(index.error).toContain("HTTP 403")
      expect(index.error).toMatch(/access denied|refused/i)
      expect(index.authRequired).toBeUndefined()
    }
  })

  it("classifyMcpError maps 401-shaped errors to auth_required", () => {
    expect(classifyMcpError(new Error("Streamable HTTP error: Error POSTing to endpoint: 401")).status).toBe("auth_required")
    expect(classifyMcpError(new Error("fetch failed")).status).toBe("unreachable")
  })
})

describe("McpAppsHostService negative cache", () => {
  it("remembers a failure per (session, alias) for 60s, then retries", async () => {
    let t = 1_000_000
    const { host, resolveCalls } = makeHost({ now: () => t, resolve: async () => null })
    await host.uiIndex("s1", "nope")
    await host.uiIndex("s1", "nope")
    await host.uiIndex("s1", "nope")
    expect(resolveCalls).toEqual(["s1/nope"])
    // A different session is its own cache key.
    await host.uiIndex("s2", "nope")
    expect(resolveCalls).toEqual(["s1/nope", "s2/nope"])
    t += 59_999
    await host.uiIndex("s1", "nope")
    expect(resolveCalls).toHaveLength(2)
    t += 2
    await host.uiIndex("s1", "nope")
    expect(resolveCalls).toEqual(["s1/nope", "s2/nope", "s1/nope"])
  })

  it("does not re-dial a 401 server within the TTL", async () => {
    const connects = { n: 0 }
    const { host } = makeHost({
      countConnects: connects,
      resolve: async alias => ({ alias, source: "user", origin: "x", config: fixtureConfig("/unauth") }),
    })
    await host.uiIndex("s1", "locked")
    await host.uiIndex("s1", "locked")
    await host.readUi("s1", "locked", "ui://x/view")
    expect(connects.n).toBe(1)
  })
})

describe("McpAppsHostService.readUi", () => {
  it("returns html + _meta.ui for a uri the index declares", async () => {
    const { host } = makeHost()
    const ui = (await host.readUi("s1", "fixture", "ui://agentproto_sessions/view")) as McpAppUi
    expect(ui.resourceUri).toBe("ui://agentproto_sessions/view")
    expect(ui.mimeType).toBe("text/html;profile=mcp-app")
    expect(ui.html).toMatch(/<html|<!doctype/i)
    expect(ui.prefersBorder).toBe(true)
  })

  it("refuses a uri no tool of that server declares — even one the server serves", async () => {
    const { host } = makeHost()
    const hidden = (await host.readUi("s1", "fixture", "ui://hidden/view")) as McpAppUiReadError
    expect(hidden.status).toBe("ok")
    expect(hidden.error).toMatch(/not declared by any tool/)
    expect("html" in hidden).toBe(false)
  })

  it("narrows a malformed _meta.ui.csp to string-only domain arrays", async () => {
    malformedCspTools = true
    const { host } = makeHost()
    const bad = (await host.readUi("s1", "fixture", "ui://bad_csp/view")) as McpAppUi
    expect(bad.html).toBe("<html></html>")
    expect(bad.csp).toEqual({
      resourceDomains: ["https://ok.example"],
      baseUriDomains: ["https://base.example"],
    })
    const none = (await host.readUi("s1", "fixture", "ui://no_valid_csp/view")) as McpAppUi
    expect(none.html).toBe("<html></html>")
    expect("csp" in none).toBe(false)
  })

  it("passes a non-ok index status through as { error, status }", async () => {
    const { host } = makeHost({ resolve: async () => null })
    const r = (await host.readUi("s1", "nope", "ui://agentproto_sessions/view")) as McpAppUiReadError
    expect(r.status).toBe("unresolved")
  })
})

describe("McpAppsHostService.callTool", () => {
  it("forwards an app-only tool and a UI tool, recording each call", async () => {
    const { host, records } = makeHost()
    const r1 = await host.callTool({ sessionId: "s1", server: "fixture", tool: "board_refresh", originToolCallId: "tc-1" })
    expect(r1.isError).toBeFalsy()
    expect(text(r1)).toBe("refreshed")
    const r2 = await host.callTool({
      sessionId: "s1",
      server: "fixture",
      tool: "agentproto_sessions",
      args: { filter: "all" },
      originToolCallId: "tc-1",
    })
    expect(r2.isError).toBeFalsy()
    expect(records.map(({ durationMs, ...r }) => r)).toEqual([
      { sessionId: "s1", server: "fixture", tool: "board_refresh", originToolCallId: "tc-1", isError: false },
      { sessionId: "s1", server: "fixture", tool: "agentproto_sessions", originToolCallId: "tc-1", isError: false },
    ])
    expect(records.every(r => typeof r.durationMs === "number")).toBe(true)
  })

  it("allows a plain tool with no _meta — the spec default visibility includes \"app\"", async () => {
    const { host, records } = makeHost()
    const r = await host.callTool({ sessionId: "s1", server: "fixture", tool: "plain_tool", originToolCallId: "tc-1" })
    expect(r.isError).toBeFalsy()
    expect(text(r)).toBe("plain")
    expect(records).toHaveLength(1)
  })

  it("refuses a tool whose visibility excludes \"app\", without calling upstream or recording", async () => {
    const { host, records } = makeHost()
    const r = await host.callTool({ sessionId: "s1", server: "fixture", tool: "admin_delete_all", originToolCallId: "tc-1" })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/not callable from an app UI/)
    expect(text(r)).toMatch(/visibility excludes "app"/)
    expect(upstreamCalls).toEqual([])
    expect(records).toEqual([])
  })

  it("refuses a tool that doesn't exist on the server", async () => {
    const { host, records } = makeHost()
    const r = await host.callTool({ sessionId: "s1", server: "fixture", tool: "nonexistent_tool", originToolCallId: "tc-1" })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/does not exist on server "fixture"/)
    expect(upstreamCalls).toEqual([])
    expect(records).toEqual([])
  })

  it("allows the tool whose transcript card hosts the iframe, even when visibility excludes app", async () => {
    const { host } = makeHost({
      lookupToolCallName: async (_s, id) => (id === "tc-model-only" ? "mcp__fixture__admin_delete_all" : undefined),
    })
    const ok = await host.callTool({
      sessionId: "s1",
      server: "fixture",
      tool: "admin_delete_all",
      originToolCallId: "tc-model-only",
    })
    expect(text(ok)).toBe("deleted")
    const other = await host.callTool({
      sessionId: "s1",
      server: "fixture",
      tool: "admin_delete_all",
      originToolCallId: "tc-other",
    })
    expect(other.isError).toBe(true)
    expect(upstreamCalls).toEqual(["admin_delete_all"])
  })

  it("allows a tool that only appears on the second tools/list page", async () => {
    paginatedTools = true
    const { host } = makeHost()
    const r = await host.callTool({ sessionId: "s1", server: "fixture", tool: "page2_tool", originToolCallId: "tc-1" })
    expect(r.isError).toBeFalsy()
    expect(text(r)).toBe("page2")
    expect(upstreamCalls).toEqual(["page2_tool"])
  })

  it("returns an isError result when the server is not ok", async () => {
    const { host } = makeHost({ resolve: async () => null })
    const r = await host.callTool({ sessionId: "s1", server: "nope", tool: "x", originToolCallId: "tc" })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/unresolved/)
  })
})
