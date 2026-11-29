import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import { McpError, REDACTED_NOTICE, SseParser, createMcpClient, parseSseMessages } from "../node"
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

/** A fetch stub: a normal initialize, then replies from `stream` (a chunked body that never ends). */
function openStreamFetch(chunks: string[]): typeof fetch {
  return (async (_u: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { id?: number; method: string }
    if (body.method === "initialize") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json" } })
    }
    if (body.id === undefined) return new Response(null, { status: 202 })
    const enc = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Enqueued one by one; the stream is never closed.
        for (const c of chunks) controller.enqueue(enc.encode(c.replace("%ID%", String(body.id))))
      },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream" } })
  }) as unknown as typeof fetch
}

describe("mcp client: framing on an open stream", () => {
  const reply = (eol: string) => `event: message${eol}data: {"jsonrpc":"2.0","id":%ID%,"result":{"tools":[{"name":"é€😀"}]}}${eol}${eol}`

  it.each([
    ["bare CR", "\r"],
    ["CRLF", "\r\n"],
    ["LF", "\n"],
  ])("answers on a %s reply without waiting for the stream to end", async (_n, eol) => {
    const client = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: openStreamFetch([reply(eol)]), timeoutMs: 1500 })
    const tools = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(["é€😀"])
  })

  it("assembles a reply that arrives in pieces, cut inside a delimiter and inside a character", async () => {
    const whole = reply("\r\n").replace("%ID%", "%ID%")
    const cuts = [whole.slice(0, 20), whole.slice(20, whole.indexOf("é") + 0), whole.slice(whole.indexOf("é"), whole.length - 3), whole.slice(whole.length - 3, whole.length - 1), whole.slice(whole.length - 1)]
    const client = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: openStreamFetch(cuts), timeoutMs: 1500 })
    expect((await client.listTools()).map((t) => t.name)).toEqual(["é€😀"])
  })

  it("ignores a notification and a response to another request that come first", async () => {
    const noise = `event: message\rdata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\r\revent: message\rdata: {"jsonrpc":"2.0","id":777,"result":{"tools":[{"name":"wrong"}]}}\r\r`
    const client = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: openStreamFetch([noise, reply("\r")]), timeoutMs: 1500 })
    expect((await client.listTools()).map((t) => t.name)).toEqual(["é€😀"])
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
      expect(client.scrub(`x ${encodeURIComponent(SECRET)} y`)).not.toContain("abcd-secret-1234")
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

describe("scrubbing: wrapped forms, fields and causes", () => {
  const SECRET = "tok/en+a b&c=%d~é"
  const cases: Record<string, string> = {
    raw: `bad ${SECRET} here`,
    "url-encoded, upper-case hex": `bad ${encodeURIComponent(SECRET)} here`,
    "url-encoded, lower-case hex": `bad ${encodeURIComponent(SECRET).toLowerCase().replace(/%([0-9a-f]{2})/g, (_m, h: string) => `%${h}`)} here`,
    "form-encoded": `bad ${encodeURIComponent(SECRET).replace(/%20/g, "+")} here`,
    "unicode escapes": `bad ${[...SECRET].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")} here`,
    "upper-case unicode escapes": `bad ${[...SECRET].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`).join("")} here`,
    "inside JSON text": JSON.stringify({ error: "x", detail: { header: SECRET } }),
    "double percent-encoded": `bad ${encodeURIComponent(encodeURIComponent(SECRET))} here`,
    "percent-encoded inside JSON": JSON.stringify({ url: `https://x.test/?k=${encodeURIComponent(SECRET)}` }),
  }
  const carries = (text: string) => ["tok/en+a b&c=%d~é", "tok/en", "tok%2Fen", "tok%2fen", "u0074u006f", "tok\\u002fen", "tok\\u002Fen"].some((x) => text.includes(x)) || text.includes("%25d")
  const clientFor = (headers: Record<string, string>) => createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", headers })

  it.each(Object.entries(cases))("removes the value, %s", (_name, text) => {
    const c = clientFor({ "x-key": SECRET })
    const out = c.scrub(text)
    expect(out).not.toContain(SECRET)
    expect(carries(out)).toBe(false)
    expect(out.length).toBeGreaterThan(0)
  })

  it("drops a text it cannot cut safely, with a fixed notice", () => {
    const out = clientFor({ "x-key": SECRET }).scrub(cases["double percent-encoded"]!)
    expect(out).toBe(REDACTED_NOTICE)
  })

  it("scrubs a value split across result blocks (the concatenation)", async () => {
    const stub = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json" } })
      if (body.id === undefined) return new Response(null, { status: 202 })
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "failed with key-ABC" }, { type: "text", text: "DEF-123 and more" }] } }), { headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stub, headers: { "x-key": "key-ABCDEF-123" } })
    const r = await c.callTool("t")
    expect(JSON.stringify(r)).not.toMatch(/key-ABC|DEF-123/)
    expect(r.isError).toBe(true)
  })

  it("touches only remote text fields, never the protocol control fields", async () => {
    const stub = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json" } })
      if (body.id === undefined) return new Response(null, { status: 202 })
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "text says text and true" }, { type: "image", data: "text", mimeType: "text" }] } }), { headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    // Header values that equal protocol words.
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stub, headers: { a: "text", b: "true", c: "content" } })
    const r = await c.callTool("t")
    expect(r.isError).toBe(true)
    expect(r.content![0]!.type).toBe("text")
    expect(r.content![0]!.text).toBe("[redacted] says [redacted] and [redacted]")
    // Control fields stay; other strings of a non-text block are remote data and are scrubbed.
    expect(r.content![1]).toEqual({ type: "image", data: "[redacted]", mimeType: "text" })
  })

  it("scrubs the cause of a timeout and of an abort", async () => {
    const leaky = (async (_u: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("aborted talking to key-SECRET-777", "AbortError")))
      })) as unknown as typeof fetch
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: leaky, headers: { "x-key": "key-SECRET-777" } })
    const t = (await c.listTools({ timeoutMs: 30 }).catch((e: unknown) => e)) as McpError
    expect(t.kind).toBe("timeout")
    const ctl = new AbortController()
    setTimeout(() => ctl.abort(new Error("stopped by key-SECRET-777")), 20)
    const a = (await createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: leaky, headers: { "x-key": "key-SECRET-777" } }).listTools({ signal: ctl.signal }).catch((e: unknown) => e)) as McpError
    expect(a.kind).toBe("aborted")
    for (const e of [t, a]) {
      const chain = `${e.message} ${String((e.cause as Error | undefined)?.message)} ${String((e.cause as Error | undefined)?.stack)}`
      expect(chain).not.toContain("key-SECRET-777")
    }
  })
})

describe("scrubbing reaches every remote string", () => {
  const stubWith = (result: unknown): typeof fetch =>
    (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json" } })
      if (body.id === undefined) return new Response(null, { status: 202 })
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch

  it("scrubs resource blocks, structured content keys and values, and tool descriptions", async () => {
    const secret = "key-ZZZ-4242"
    const res = {
      content: [{ type: "resource", resource: { uri: `file://x?k=${secret}`, text: `echo ${secret}` } }],
      structuredContent: { [`k-${secret}`]: `v-${secret}`, nested: [secret] },
    }
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stubWith(res), headers: { "x-key": secret } })
    const r = await c.callTool("t")
    expect(JSON.stringify(r)).not.toContain(secret)
    expect(r.content![0]!.type).toBe("resource")
    const list = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stubWith({ tools: [{ name: "keep-name", title: `t ${secret}`, description: `d ${secret}`, inputSchema: { properties: { a: { description: secret } } } }] }), headers: { "x-key": secret } })
    const tools = await list.listTools()
    expect(JSON.stringify(tools)).not.toContain(secret)
    expect(tools[0]!.name).toBe("keep-name")
  })
})

describe("session recovery and the initialize result", () => {
  it("recovers on an HTTP 404 whatever the body, and a failed replay is never kept", async () => {
    let inits = 0
    const stub = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      const sid = (init.headers as Record<string, string>)["mcp-session-id"]
      if (body.method === "initialize") {
        inits++
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json", "mcp-session-id": `s${inits}` } })
      }
      if (body.id === undefined) return new Response(null, { status: 202 })
      // Every session is rejected with a JSON-RPC error body, status 404.
      if (sid) return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "session not found" } }), { status: 404, headers: { "content-type": "application/json" } })
      return new Response("{}", { status: 500 })
    }) as unknown as typeof fetch
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stub })
    const e = (await c.listTools().catch((x: unknown) => x)) as McpError
    expect(e.status).toBe(404)
    // One recovery attempt (a second initialize), and the session that failed its replay is not kept.
    expect(inits).toBe(2)
    expect(c.sessionId).toBeUndefined()
    // The next call starts from scratch (initialize, 404, one more initialize), not from the failed session.
    await c.listTools().catch(() => undefined)
    expect(inits).toBe(4)
  })

  it("recovers with a JSON-RPC error body on the 404", async () => {
    const s = await server({ framing: "json", session: true })
    const real = fetch
    let forgot = false
    const c = createMcpClient({
      endpoint: s.endpoint,
      fetch: (async (u: string, init: RequestInit) => {
        const res = await real(u, init)
        if (res.status === 404 && !forgot) {
          forgot = true
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } }), { status: 404, headers: { "content-type": "application/json" } })
        }
        return res
      }) as typeof fetch,
    })
    await c.listTools()
    s.rotateSession()
    await expect(c.listTools()).resolves.toHaveLength(5)
    expect(s.methods.filter((m) => m === "initialize")).toHaveLength(2)
  })

  it("rejects an initialize result with no protocol version, and binds nothing", async () => {
    const stub = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id?: number }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { capabilities: {} } }), { headers: { "content-type": "application/json", "mcp-session-id": "never" } })
    }) as unknown as typeof fetch
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stub })
    const e = (await c.listTools().catch((x: unknown) => x)) as McpError
    expect(e).toMatchObject({ kind: "protocol" })
    expect(c.sessionId).toBeUndefined()
    expect(c.protocolVersion).toBe("2025-06-18")
  })
})

describe("aggregate scrubbing replaces only the blocks a remaining span touches", () => {
  const KEY = "key-ABCDEF-123"
  async function blocks(texts: string[]): Promise<string[]> {
    const stub = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json" } })
      if (body.id === undefined) return new Response(null, { status: 202 })
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: texts.map((text) => ({ type: "text", text })) } }), { headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const r = await createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stub, headers: { "x-key": KEY } }).callTool("t")
    return r.content!.map((b) => String(b.text))
  }

  it("a complete value in one block: only that block changes (inline)", async () => {
    expect(await blocks(["first", `has ${KEY} inside`, "third"])).toEqual(["first", "has [redacted] inside", "third"])
  })

  it("a span across two blocks: those two are replaced, the others stay", async () => {
    const out = await blocks(["before", "tail key-ABC", "DEF-123 head", "after"])
    expect(out).toEqual(["before", REDACTED_NOTICE, REDACTED_NOTICE, "after"])
  })

  it("both together", async () => {
    const out = await blocks(["a", `whole ${KEY}`, "b", "split key-AB", "CDEF-123 end", "c"])
    expect(out).toEqual(["a", "whole [redacted]", "b", REDACTED_NOTICE, REDACTED_NOTICE, "c"])
  })
})

describe("cleanup next to a shared handshake or recovery", () => {
  /** A server whose initialize can be held back, and whose session can be forgotten. */
  function stub() {
    const state = { hold: false, inits: 0, session: "s1", live: new Set<string>() }
    const fetchStub = (async (_u: string, init: RequestInit) => {
      // Like the real fetch: a request whose signal is already aborted does not go out.
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError")
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      const sid = (init.headers as Record<string, string>)["mcp-session-id"]
      if (body.method === "initialize") {
        state.inits++
        if (state.hold) await new Promise<void>((_r, rej) => init.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))))
        state.session = `s${state.inits}`
        state.live.add(state.session)
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json", "mcp-session-id": state.session } })
      }
      if (body.id === undefined) return new Response(null, { status: 202 })
      if (sid && !state.live.has(sid)) return new Response("gone", { status: 404 })
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } }), { headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    return { state, fetchStub }
  }

  it("a cleanup call waits for a stalled recovery only within its own deadline", async () => {
    const { state, fetchStub } = stub()
    const run = new AbortController()
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: fetchStub, signal: run.signal, timeoutMs: 20_000 })
    await c.callTool("t")
    // The server forgets the session; the next init stalls.
    state.live.clear()
    state.hold = true
    const foreground = c.callTool("t").catch((e: unknown) => e)
    while (state.inits < 2) await new Promise((r) => setTimeout(r, 5))
    const t0 = Date.now()
    const cleanup = (await c.callTool("t", {}, { detached: true, timeoutMs: 150 }).catch((e: unknown) => e)) as McpError
    expect(cleanup).toBeInstanceOf(McpError)
    expect(cleanup.kind).toBe("timeout")
    expect(Date.now() - t0).toBeLessThan(2000)
    run.abort()
    await foreground
  })

  it("a cleanup call starts the recovery itself when the foreground one was cancelled", async () => {
    const { state, fetchStub } = stub()
    const run = new AbortController()
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: fetchStub, signal: run.signal, timeoutMs: 20_000 })
    await c.callTool("t")
    state.live.clear()
    state.hold = true
    const foreground = c.callTool("t").catch((e: unknown) => e)
    while (state.inits < 2) await new Promise((r) => setTimeout(r, 5))
    // The cleanup call is already waiting on the stalled recovery when the run is cancelled.
    const cleanup = c.callTool("t", {}, { detached: true, timeoutMs: 3000 })
    await new Promise((r) => setTimeout(r, 30))
    state.hold = false
    run.abort()
    const result = await cleanup
    expect(result.content![0]!.text).toBe("ok")
    expect((await foreground) as McpError).toMatchObject({ kind: "aborted" })
  })

  it("starts a handshake of its own when none exists and the run was already cancelled", async () => {
    const { fetchStub } = stub()
    const run = new AbortController()
    run.abort()
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: fetchStub, signal: run.signal })
    expect((await c.callTool("t").catch((e: unknown) => e)) as McpError).toMatchObject({ kind: "aborted" })
    const r = await c.callTool("t", {}, { detached: true, timeoutMs: 1000 })
    expect(r.content![0]!.text).toBe("ok")
  })
})

describe("recovery keys on the status alone", () => {
  it.each([
    ["an empty body", ""],
    ["a null body", "null"],
    ["an array with a null member", "[null]"],
    ["an array with a string", '["x"]'],
    ["text that is not JSON", "no such session"],
  ])("a 404 with %s still recovers", async (_n, body) => {
    let inits = 0
    let first = true
    const stub = (async (_u: string, init: RequestInit) => {
      const req = JSON.parse(String(init.body)) as { id?: number; method: string }
      const sid = (init.headers as Record<string, string>)["mcp-session-id"]
      if (req.method === "initialize") {
        inits++
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json", "mcp-session-id": `s${inits}` } })
      }
      if (req.id === undefined) return new Response(null, { status: 202 })
      if (sid === "s1" && first) {
        first = false
        return new Response(body, { status: 404, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [] } }), { headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch
    const c = createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stub })
    await expect(c.listTools()).resolves.toEqual([])
    expect(inits).toBe(2)
  })
})

describe("redirects are followed only within the origin", () => {
  const raw: Server[] = []
  afterEach(async () => {
    while (raw.length) await new Promise((r) => raw.pop()!.close(() => r(undefined)))
  })
  interface Seen {
    method?: string
    url?: string
    auth?: string
  }
  async function listen(handler: (req: IncomingMessage, res: import("node:http").ServerResponse, seen: Seen[]) => void): Promise<{ base: string; seen: Seen[] }> {
    const seen: Seen[] = []
    const srv = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, auth: String(req.headers.authorization ?? "") })
      handler(req, res, seen)
    })
    raw.push(srv)
    srv.closeAllConnections?.()
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
    return { base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen }
  }
  const rpcOk = (req: IncomingMessage, res: import("node:http").ServerResponse) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      if (req.method === "DELETE") return void res.writeHead(200).end()
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: number; method?: string }
      if (body.id === undefined) return void res.writeHead(202).end()
      const result = body.method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [{ name: "t" }] }
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }))
    })
  }

  it("follows a same-origin redirect and resends its credentials there", async () => {
    const a = await listen((req, res) => (req.url === "/mcp" ? void res.writeHead(307, { location: "/moved/mcp" }).end() : rpcOk(req, res)))
    const client = createMcpClient({ endpoint: `${a.base}/mcp`, headers: { authorization: "Bearer same-origin-token" } })
    await expect(client.listTools()).resolves.toHaveLength(1)
    const moved = a.seen.filter((s) => s.url === "/moved/mcp")
    expect(moved.length).toBeGreaterThan(0)
    expect(moved.every((s) => s.auth === "Bearer same-origin-token" && s.method === "POST")).toBe(true)
  })

  it.each([301, 302, 307, 308])("refuses a cross-origin redirect (%i) with a typed error, and sends nothing there", async (status) => {
    const other = await listen((req, res) => rpcOk(req, res))
    const a = await listen((_req, res) => void res.writeHead(status, { location: `${other.base}/mcp?token=in-the-location` }).end())
    const client = createMcpClient({ endpoint: `${a.base}/mcp`, headers: { authorization: "Bearer must-not-travel" } })
    const e = (await client.listTools().catch((x: unknown) => x)) as McpError
    expect(e).toBeInstanceOf(McpError)
    expect(e.kind).toBe("http")
    expect(e.status).toBe(status)
    expect(e.message).toMatch(/another origin/)
    expect(e.message).not.toContain("in-the-location")
    expect(other.seen).toEqual([])
  })

  it("refuses it for every method: a DELETE (ending the session) is not sent across origins either", async () => {
    const other = await listen((req, res) => rpcOk(req, res))
    let redirect = false
    const a = await listen((req, res) => {
      if (redirect) return void res.writeHead(307, { location: `${other.base}/mcp` }).end()
      rpcOk(req, res)
    })
    const client = createMcpClient({ endpoint: `${a.base}/mcp`, headers: { authorization: "Bearer must-not-travel" } })
    await client.listTools()
    expect(client.sessionId).toBe("sess")
    redirect = true
    await client.close()
    expect(other.seen).toEqual([])
    // A notification or a call in the middle of a session is the same.
    const e = (await createMcpClient({ endpoint: `${a.base}/mcp`, headers: { authorization: "Bearer must-not-travel" } }).listTools().catch((x: unknown) => x)) as McpError
    expect(e.kind).toBe("http")
    expect(other.seen).toEqual([])
  })
})

describe("the end of a reply does not wait for the rest of the stream", () => {
  it("returns promptly when the body is one branch of a tee whose other branch stays open", async () => {
    const stub = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json" } })
      if (body.id === undefined) return new Response(null, { status: 202 })
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "t" }] } })}\n\n`))
        },
      })
      // cancel() on this branch waits for the other branch, which nobody reads or cancels.
      const [mine] = source.tee()
      return new Response(mine, { headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    const t0 = Date.now()
    const tools = await createMcpClient({ endpoint: "http://127.0.0.1:1/mcp", fetch: stub, timeoutMs: 1500 }).listTools()
    expect(tools).toHaveLength(1)
    expect(Date.now() - t0).toBeLessThan(1000)
  })
})
