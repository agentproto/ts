import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { setMcpCredentialDeps } from "../credential-deps.js"
import { classifyMcpError } from "../apps-host.js"
import { McpProxyRegistry, describeMcpError } from "../proxy.js"
import { IMPORTED_MCPS_PATH, saveImportedMcps, type ImportedMcpEntry } from "../imports.js"

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

type Mode = "ok" | { status: number; body?: string; headers?: Record<string, string> }

function startServer() {
  let mode: Mode = "ok"
  const server: Server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end()
      return
    }
    if (typeof mode !== "string") {
      // consume body to avoid socket issues
      await readBody(req).catch(() => {})
      if (mode.body === undefined) {
        res.writeHead(mode.status, mode.headers ?? {}).end()
      } else {
        res.writeHead(mode.status, { "content-type": "text/plain", ...(mode.headers ?? {}) }).end(mode.body)
      }
      return
    }
    const mcp = new McpServer({ name: "shop", version: "0.0.0" })
    mcp.tool("search_catalog", "Search the catalog", async () => ({
      content: [{ type: "text", text: "[]" }],
    }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on("close", () => {
      void transport.close()
      void mcp.close()
    })
    await mcp.connect(transport)
    await transport.handleRequest(req, res, JSON.parse((await readBody(req)) || "null"))
  })
  return {
    server,
    setMode(m: Mode) {
      mode = m
    },
  }
}

describe("MCP HTTP status in proxy errors", () => {
  let home: string
  let srv: ReturnType<typeof startServer>
  let url: string

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "mcp-http-status-"))
    vi.stubEnv("AGENTPROTO_HOME", home)
    setMcpCredentialDeps({})
    srv = startServer()
    await new Promise<void>(r => srv.server.listen(0, "127.0.0.1", () => r()))
    url = `http://127.0.0.1:${(srv.server.address() as AddressInfo).port}/mcp`
    const entry: ImportedMcpEntry = {
      id: "manual:test:shop",
      alias: "shop",
      addedAt: "2026-01-01T00:00:00.000Z",
      snapshot: { id: "manual:test:shop", source: "workspace", scope: "manual", name: "shop", type: "http", url },
      resolve: "snapshot",
    }
    await saveImportedMcps({ version: 1, imports: [entry] }, IMPORTED_MCPS_PATH())
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    srv.server.closeAllConnections()
    await new Promise<void>(r => srv.server.close(() => r()))
    await rm(home, { recursive: true, force: true })
  })

  it("surfaces 401 with empty body on first connection as authRequired", async () => {
    srv.setMode({ status: 401 })
    const reg = new McpProxyRegistry()
    const res = await reg.listTools("shop")
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain("401")

    const status = (await reg.listAliases()).find(a => a.alias === "shop")!
    expect(status.status).toBe("error")
    expect(status.lastError).toContain("401")
    expect(status.authRequired).toBeTruthy()
  })

  it("surfaces 401 with empty body on an already connected tool as authRequired", async () => {
    const reg = new McpProxyRegistry()
    const before = await reg.listTools("shop")
    expect(before.ok).toBe(true)

    srv.setMode({ status: 401 })
    const call = await reg.callTool("shop", "search_catalog", {})
    expect(call.ok).toBe(false)
    if (!call.ok) expect(call.error).toContain("401")

    const status = (await reg.listAliases()).find(a => a.alias === "shop")!
    expect(status.status).toBe("error")
    expect(status.lastError).toContain("401")
    expect(status.authRequired).toBeTruthy()
  })

  it("keeps a 401 with text readable and recognized", async () => {
    srv.setMode({ status: 401, body: "Unauthorized: bad token" })
    const reg = new McpProxyRegistry()
    const res = await reg.listTools("shop")
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toContain("401")
      expect(res.error).toContain("Unauthorized: bad token")
    }
    const status = (await reg.listAliases()).find(a => a.alias === "shop")!
    expect(status.authRequired).toBeTruthy()
  })

  it("does not mark 500 or 403 without body as authRequired", async () => {
    for (const code of [500, 403]) {
      srv.setMode({ status: code })
      const reg = new McpProxyRegistry()
      const res = await reg.listTools("shop")
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error).toContain(String(code))

      const status = (await reg.listAliases()).find(a => a.alias === "shop")!
      expect(status.lastError).toContain(String(code))
      expect(status.authRequired).toBeUndefined()
    }
  })

  it("keeps a connected client on 403 whatever the body says", async () => {
    const reg = new McpProxyRegistry()
    expect((await reg.listTools("shop")).ok).toBe(true)

    for (const body of [undefined, "forbidden", "Unauthorized: body text"]) {
      srv.setMode({ status: 403, ...(body !== undefined ? { body } : {}) })
      const call = await reg.callTool("shop", "search_catalog", {})
      expect(call.ok).toBe(false)
      if (!call.ok) {
        expect(call.answered).toBe(true)
        expect(call.error).toContain("HTTP 403")
        expect(call.error).toMatch(/access denied|refused/i)
      }

      const status = (await reg.listAliases()).find(a => a.alias === "shop")!
      expect(status.status).toBe("connected")
      expect(status.lastError).toBeUndefined()
      expect(status.authRequired).toBeUndefined()
    }

    srv.setMode("ok")
    expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)
  })

  it("captures WWW-Authenticate insufficient_scope from a real SDK 403", async () => {
    const reg = new McpProxyRegistry()
    expect((await reg.listTools("shop")).ok).toBe(true)

    srv.setMode({
      status: 403,
      headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="catalog.write"' },
    })
    const call = await reg.callTool("shop", "search_catalog", {})
    expect(call.ok).toBe(false)
    if (!call.ok) {
      expect(call.answered).toBe(true)
      expect(call.error).toContain("HTTP 403")
      expect(call.error).toMatch(/authorization is missing the required scope/i)
    }
    const status = (await reg.listAliases()).find(a => a.alias === "shop")!
    expect(status.status).toBe("connected")
    expect(status.authRequired).toBeUndefined()

    srv.setMode("ok")
    expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)
  })

  it("surfaces a refused tools/list refresh instead of returning stale tools", async () => {
    let clock = 1_000_000
    const reg = new McpProxyRegistry({ toolCacheTtlMs: 1000, now: () => clock })
    expect((await reg.listTools("shop")).ok).toBe(true)

    srv.setMode({ status: 403 })
    clock += 1001
    const stale = await reg.listTools("shop")
    expect(stale.ok).toBe(false)
    if (!stale.ok) {
      expect(stale.error).toContain("HTTP 403")
      expect(stale.error).toMatch(/access denied|refused/i)
      expect(stale.error).not.toMatch(/client not connected/i)
    }
    const status = (await reg.listAliases()).find(a => a.alias === "shop")!
    expect(status.status).toBe("connected")
    expect(status.lastError).toContain("HTTP 403")
    expect(status.authRequired).toBeUndefined()

    srv.setMode("ok")
    expect((await reg.listTools("shop")).ok).toBe(true)
  })

  it("decides by HTTP status before response text in both classifiers", () => {
    const forbiddenText = new StreamableHTTPError(403, "Error POSTing to endpoint: forbidden")
    const emptyForbidden = new StreamableHTTPError(403, "Error POSTing to endpoint: ")
    const unauthorizedWithForbiddenText = new StreamableHTTPError(401, "Error POSTing to endpoint: forbidden")
    const serverErrorWithForbiddenText = new StreamableHTTPError(500, "Error POSTing to endpoint: forbidden")
    const plainForbiddenWithoutCode = new Error("Forbidden")

    for (const err of [forbiddenText, emptyForbidden]) {
      const error = describeMcpError(err)
      expect(error).toContain("HTTP 403")
      expect(error).toMatch(/access denied|refused/i)
      expect(classifyMcpError(err)).toMatchObject({ status: "refused", error })
    }
    expect(classifyMcpError(unauthorizedWithForbiddenText).status).toBe("auth_required")
    expect(classifyMcpError(unauthorizedWithForbiddenText).error).toContain("401")
    expect(classifyMcpError(serverErrorWithForbiddenText).status).toBe("unreachable")
    expect(classifyMcpError(serverErrorWithForbiddenText).error).toContain("500")
    // Without a status code, keep the historical text-based behavior.
    expect(classifyMcpError(plainForbiddenWithoutCode).status).toBe("unreachable")
    expect(describeMcpError(plainForbiddenWithoutCode)).toBe("Forbidden")

    // An explicit scope refusal on 403 is named, but still keeps the connection status.
    const insufficientScope = Object.assign(
      new StreamableHTTPError(403, "Error POSTing to endpoint: "),
      { headers: new Headers({ "WWW-Authenticate": 'Bearer error="insufficient_scope"' }) }
    )
    const scoped = classifyMcpError(insufficientScope)
    expect(scoped.status).toBe("refused")
    expect(scoped.error).toMatch(/authorization is missing/i)
    expect(describeMcpError(insufficientScope)).toBe(scoped.error)
  })
})
