import { afterEach, describe, expect, it } from "vitest"
import { McpError, SseParser, createMcpClient, parseSseMessages } from "../node"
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

const bytes = (s: string) => new TextEncoder().encode(s)

describe("SseParser", () => {
  const frame = (obj: unknown) => `event: message\ndata: ${JSON.stringify(obj)}\n\n`
  const data = (events: Array<{ data: string }>) => events.map((e) => JSON.parse(e.data))

  it("returns each frame once, when it is complete", () => {
    const p = new SseParser()
    expect(p.push(bytes("event: message\ndata: {\"a\":1}\n"))).toEqual([])
    expect(data(p.push(bytes("\n")))).toEqual([{ a: 1 }])
    expect(p.push(bytes(""))).toEqual([])
    expect(data(p.push(bytes(frame({ b: 2 }))))).toEqual([{ b: 2 }])
  })

  it("handles LF, CRLF and CR line ends", () => {
    for (const eol of ["\n", "\r\n", "\r"]) {
      const text = `event: message${eol}data: {"x":1}${eol}${eol}`
      const p = new SseParser()
      // A CR may be the first half of a CRLF, so the last terminator is confirmed by what follows.
      expect(data([...p.push(bytes(text)), ...p.push(bytes(`: ping${eol}`))])).toEqual([{ x: 1 }])
    }
  })

  it("a stream that ends on a lone CR still delivers its last frame, through the client", async () => {
    const reply = `event: message\rdata: ${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [] } })}\r\r`
    const stub = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { headers: { "content-type": "application/json" } })
      if (body.id === undefined) return new Response(null, { status: 202 })
      return new Response(reply, { headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    await expect(createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stub }).listTools()).resolves.toEqual([])
  })

  it("keeps the scheme word readable and still scrubs the token", () => {
    const scrub = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", headers: { authorization: "Bearer tok-abcdef-1" } }).scrub
    expect(scrub("auth failed for Bearer tok-abcdef-1")).toBe("auth failed for [redacted]")
    expect(scrub("the Bearer scheme with tok-abcdef-1")).toBe("the Bearer scheme with [redacted]")
  })

  it("handles delimiters split across chunks, even a CRLF cut in two", () => {
    const text = 'event: message\r\ndata: {"x":1}\r\n\r\n'
    for (let cut = 1; cut < text.length; cut++) {
      const p = new SseParser()
      const got = [...p.push(bytes(text.slice(0, cut))), ...p.push(bytes(text.slice(cut)))]
      expect(data(got)).toEqual([{ x: 1 }])
    }
  })

  it("handles a multi-byte character split across chunks", () => {
    const all = bytes(`data: {"t":"é€😀"}\n\n`)
    for (let cut = 1; cut < all.length; cut++) {
      const p = new SseParser()
      const got = [...p.push(all.slice(0, cut)), ...p.push(all.slice(cut))]
      expect(data(got)).toEqual([{ t: "é€😀" }])
    }
  })

  it("joins multi-line data, skips comments and keeps the event type", () => {
    const events = new SseParser().push(bytes(': ping\n\nevent: other\ndata: a\ndata: b\n\n'))
    expect(events).toEqual([{ event: "other", data: "a\nb" }])
  })
})

describe("mcp client", () => {
  it("ignores notifications and responses to other requests, and stops when the stream stays open", async () => {
    const s = await server({ framing: "sse", sseNoise: true, keepStreamOpen: true })
    const client = createMcpClient({ endpoint: s.endpoint, timeoutMs: 3000 })
    const tools = await client.listTools()
    expect(tools).toHaveLength(5)
  })

  it("fails when the reply holds no response to the request", async () => {
    const wrongOnly = (async () =>
      new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 4242, result: {} })}\n\n`, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch
    const e = await createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: wrongOnly }).listTools().catch((x: unknown) => x)
    expect(e).toMatchObject({ kind: "protocol" })
  })

  it("binds the session id and the protocol only to a successful initialize", async () => {
    const seen: Array<Record<string, string>> = []
    let n = 0
    const stub = (async (_url: string, init: RequestInit) => {
      const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>))
      seen.push(headers)
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      n++
      if (n === 1) return new Response("boom", { status: 500, headers: { "mcp-session-id": "stale-id" } })
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), { headers: { "content-type": "application/json", "mcp-session-id": "good-id" } })
      }
      if (body.id === undefined) return new Response(null, { status: 202 })
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }), { headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const client = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stub })
    const first = await client.listTools().catch((x: unknown) => x)
    expect(first).toMatchObject({ kind: "http", status: 500 })
    expect(client.sessionId).toBeUndefined()
    await client.listTools()
    expect(client.sessionId).toBe("good-id")
    expect(client.protocolVersion).toBe("2025-03-26")
    // The failed initialize left nothing behind: no id sent with the next initialize, and the negotiated version after it.
    expect(seen[1]!["mcp-session-id"]).toBeUndefined()
    expect(seen[1]!["mcp-protocol-version"]).toBe("2025-06-18")
    expect(seen[seen.length - 1]!["mcp-session-id"]).toBe("good-id")
    expect(seen[seen.length - 1]!["mcp-protocol-version"]).toBe("2025-03-26")
  })

  it("re-initialises once, serialised, when the server forgets the session", async () => {
    const s = await server({ framing: "json", session: true })
    const client = createMcpClient({ endpoint: s.endpoint })
    await client.listTools()
    expect(client.sessionId).toBe("fake-session-1")
    s.rotateSession()
    const results = await Promise.all([client.listTools(), client.listTools(), client.listTools()])
    expect(results.every((r) => r.length === 5)).toBe(true)
    expect(client.sessionId).toBe("fake-session-2")
    expect(s.methods.filter((m) => m === "initialize")).toHaveLength(2)
  })

  describe("remote text never carries a configured header value", () => {
    const SECRET = "Bearer abcd-secret-1234"
    const SHORT = "k7"
    async function echoing() {
      const s = await server({ framing: "sse", echoHeaders: true })
      const client = createMcpClient({ endpoint: s.endpoint, headers: { authorization: SECRET, "x-short": SHORT } })
      return { s, client }
    }
    const leaks = (text: string) => text.includes("abcd-secret-1234") || text.includes(SECRET) || text.includes(encodeURIComponent(SECRET))

    it("scrubs a JSON-RPC error and its data (and the server really did echo)", async () => {
      const { s, client } = await echoing()
      s.inject.rpcError!.set("browser_navigate", -32603)
      const e = (await client.callTool("browser_navigate", {}).catch((x: unknown) => x)) as McpError
      expect(s.echoed.join("")).toContain("abcd-secret-1234")
      expect(e).toBeInstanceOf(McpError)
      expect(leaks(e.message + JSON.stringify(e.data))).toBe(false)
      expect(e.message).toContain("[redacted]")
      // Even a one-character-class short value is scrubbed.
      expect(e.message + JSON.stringify(e.data)).not.toMatch(/\bk7\b/)
    })

    it("scrubs an error result", async () => {
      const { s, client } = await echoing()
      s.inject.isError!.set("browser_navigate", "nope")
      const r = await client.callTool("browser_navigate", {})
      expect(s.echoed.join("")).toContain("abcd-secret-1234")
      expect(JSON.stringify(r)).toContain("nope")
      expect(leaks(JSON.stringify(r))).toBe(false)
    })

    it("scrubs the URL-encoded form too", async () => {
      const { s, client } = await echoing()
      s.inject.isError!.set("browser_navigate", `bad request for ?token=${encodeURIComponent(SECRET)}`)
      const r = await client.callTool("browser_navigate", {})
      expect(s.echoed.length).toBeGreaterThan(0)
      expect(leaks(JSON.stringify(r))).toBe(false)
      expect(client.scrub(`x ${encodeURIComponent(SECRET)} y`)).toBe("x [redacted] y")
    })
  })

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
    expect((e as McpError).status).toBe(401)
    expect(String((e as McpError).message)).not.toMatch(/wrong-value|s3cret-value/)
    const good = createMcpClient({ endpoint: s.endpoint, headers: { "x-token": "s3cret-value" } })
    await expect(good.listTools()).resolves.toHaveLength(5)
  })

  it("answers as soon as the reply arrives, even when the server keeps the stream open", async () => {
    const s = await server({ framing: "sse", keepStreamOpen: true })
    const client = createMcpClient({ endpoint: s.endpoint, timeoutMs: 3000 })
    const t0 = Date.now()
    await expect(client.listTools()).resolves.toHaveLength(5)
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
