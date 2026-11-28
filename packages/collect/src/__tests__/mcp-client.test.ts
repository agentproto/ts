import { afterEach, describe, expect, it } from "vitest"
import { McpError, createMcpClient, parseSseMessages } from "../node"
import { type FakeMcp, startFakeMcp } from "./fake-mcp"

const servers: FakeMcp[] = []
afterEach(async () => {
  while (servers.length) await servers.pop()!.close()
})
async function server(...args: Parameters<typeof startFakeMcp>): Promise<FakeMcp> {
  const s = await startFakeMcp(...args)
  servers.push(s)
  return s
}

describe("parseSseMessages", () => {
  it("reads message events and ignores comments and other events", () => {
    const text = ': ping\n\nevent: other\ndata: {"id":9}\n\nevent: message\ndata: {"id":1,"result":{}}\n\nevent: message\ndata: {"id":2,\ndata: "result":1}\n\n'
    expect(parseSseMessages(text).map((m) => m.id)).toEqual([1, 2])
  })
})

describe("mcp client", () => {
  it("handshakes, lists tools and calls one over SSE, statelessly", async () => {
    const s = await server({ framing: "sse" })
    const client = createMcpClient({ endpoint: s.endpoint })
    const tools = await client.listTools()
    expect(tools.map((t) => t.name)).toContain("browser_evaluate")
    const res = await client.callTool("browser_new_tab", {})
    expect(res.content?.[0]?.text).toContain("tabId")
    expect(s.methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"])
    expect(client.sessionId).toBeUndefined()
    expect(s.headersSeen.every((h) => h["mcp-session-id"] === undefined)).toBe(true)
    expect(s.headersSeen[0]!["mcp-protocol-version"]).toBe("2025-06-18")
    expect(s.headersSeen[0]!.accept).toContain("text/event-stream")
  })

  it("reads plain JSON replies and sends the session id back", async () => {
    const s = await server({ framing: "json", session: true })
    const client = createMcpClient({ endpoint: s.endpoint })
    await client.listTools()
    expect(client.sessionId).toBe("fake-session-1")
    expect(s.headersSeen[0]!["mcp-session-id"]).toBeUndefined()
    expect(s.headersSeen.slice(1).every((h) => h["mcp-session-id"] === "fake-session-1")).toBe(true)
    await client.close()
    expect(client.sessionId).toBeUndefined()
  })

  it("sends configured headers and keeps their values out of errors", async () => {
    const s = await server({ requireHeader: { name: "x-token", value: "s3cret-value" } })
    const bad = createMcpClient({ endpoint: s.endpoint, headers: { "x-token": "wrong-value" } })
    const e = await bad.listTools().catch((x: unknown) => x)
    expect(e).toBeInstanceOf(McpError)
    expect((e as McpError).kind).toBe("http")
    expect((e as McpError).code).toBe(401)
    expect(String((e as McpError).message)).not.toMatch(/wrong-value|s3cret-value/)
    const good = createMcpClient({ endpoint: s.endpoint, headers: { "x-token": "s3cret-value" } })
    await expect(good.listTools()).resolves.toHaveLength(4)
  })

  it("answers as soon as the reply arrives, even when the server keeps the stream open", async () => {
    const s = await server({ framing: "sse", keepStreamOpen: true })
    const client = createMcpClient({ endpoint: s.endpoint, timeoutMs: 3000 })
    const t0 = Date.now()
    await expect(client.listTools()).resolves.toHaveLength(4)
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it("turns a JSON-RPC error into a typed error", async () => {
    const s = await server()
    s.inject.rpcError!.set("browser_navigate", -32603)
    const client = createMcpClient({ endpoint: s.endpoint })
    const e = await client.callTool("browser_navigate", {}).catch((x: unknown) => x)
    expect(e).toMatchObject({ name: "McpError", kind: "rpc", code: -32603 })
  })

  it("times out and aborts", async () => {
    const s = await server()
    s.inject.hang!.add("browser_navigate")
    const client = createMcpClient({ endpoint: s.endpoint })
    const t = await client.callTool("browser_navigate", {}, { timeoutMs: 60 }).catch((x: unknown) => x)
    expect(t).toMatchObject({ kind: "timeout" })
    const ctl = new AbortController()
    const p = client.callTool("browser_navigate", {}, { signal: ctl.signal }).catch((x: unknown) => x)
    setTimeout(() => ctl.abort(), 30)
    expect(await p).toMatchObject({ kind: "aborted" })
  })

  it("reports an unreachable server as a network error", async () => {
    const s = await server()
    const endpoint = s.endpoint
    await s.close()
    servers.pop()
    const e = await createMcpClient({ endpoint, timeoutMs: 500 }).listTools().catch((x: unknown) => x)
    expect(e).toMatchObject({ kind: "network" })
  })
})
