/**
 * A long-lived proxy client must not recompile (and keep) every tool's
 * `outputSchema` on each `tools/list`.
 *
 * The SDK's default `AjvJsonSchemaValidator` compiles each schema object it
 * is handed, and Ajv caches compiled schemas by object identity: a re-list
 * brings fresh objects, so the cache grew by one compiled schema per tool per
 * re-list for the client's whole life (139 MB in one import's client after
 * 8 h of TTL re-lists on the local daemon, 2026-12-21).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv"
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { openMcpClient, safeClose } from "../client-pool.js"
import { createContentKeyedSchemaValidator } from "../schema-validator-cache.js"

const TOOLS = ["alpha", "beta", "gamma"]
const LISTS = 30

let httpServer: Server
let baseUrl: string

function buildServer(): McpServer {
  const server = new McpServer({ name: "schema-fixture", version: "1.0.0" })
  server.server.registerCapabilities({ tools: {} })
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: TOOLS.map(name => ({
      name,
      inputSchema: { type: "object" as const },
      outputSchema: {
        type: "object" as const,
        properties: { [name]: { type: "string" } },
        required: [name],
      },
    })),
  }))
  return server
}

beforeAll(async () => {
  httpServer = createServer(async (req, res) => {
    const server = buildServer()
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
  httpServer.closeAllConnections?.()
  await new Promise<void>(resolve => httpServer.close(() => resolve()))
})

describe("proxy client output-schema validators", () => {
  it("compiles each tool's outputSchema once across repeated tools/list", async () => {
    const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator")
    const client = await openMcpClient({ type: "http", url: `${baseUrl}/mcp` }, { label: "fixture" })
    try {
      for (let i = 0; i < LISTS; i++) {
        const { tools } = await client.listTools()
        expect(tools).toHaveLength(TOOLS.length)
      }
      // Old behavior: TOOLS.length * LISTS compiles, all kept by Ajv.
      expect(compile).toHaveBeenCalledTimes(TOOLS.length)
    } finally {
      compile.mockRestore()
      await safeClose(client)
    }
  })
})

describe("createContentKeyedSchemaValidator", () => {
  it("reuses a validator for an equal schema and still validates", () => {
    const v = createContentKeyedSchemaValidator()
    const a = v.getValidator<{ x: string }>({ type: "object", properties: { x: { type: "string" } }, required: ["x"] })
    const b = v.getValidator<{ x: string }>({ type: "object", properties: { x: { type: "string" } }, required: ["x"] })
    expect(b).toBe(a)
    expect(v.size).toBe(1)
    expect(a({ x: "ok" }).valid).toBe(true)
    expect(a({ x: 1 }).valid).toBe(false)
  })

  it("starts over with a fresh inner validator past the cap", () => {
    let inners = 0
    const v = createContentKeyedSchemaValidator({
      maxSchemas: 2,
      createInner: () => {
        inners += 1
        return new AjvJsonSchemaValidator()
      },
    })
    for (let i = 0; i < 5; i++) v.getValidator({ type: "object", properties: { [`k${i}`]: { type: "number" } } })
    expect(v.size).toBeLessThanOrEqual(2)
    expect(inners).toBe(3)
  })
})
