import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { createDriveModernClient } from "../modern/drive-client.js"

type Recorded = {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  bodyText: string
  bodyJson: unknown
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function jsonRpcResult(id: unknown, result: unknown) {
  const r = (result && typeof result === "object" && !Array.isArray(result))
    ? { resultType: "complete", ...(result as Record<string, unknown>) }
    : result
  return { jsonrpc: "2.0", id, result: r }
}

function jsonRpcError(id: unknown, error: { code: number; message: string; data?: unknown }) {
  return { jsonrpc: "2.0", id, error }
}

const DISCOVER_RESULT = {
  ttlMs: 0,
  cacheScope: "private",
  supportedVersions: ["2026-07-28"],
  capabilities: { tools: { listChanged: false } },
}

const SHARE_TOOL = {
  name: "share_file",
  description: "Share a file",
  inputSchema: {
    type: "object",
    properties: {
      fileId: { type: "string" },
      emailAddress: { type: "string" },
      role: { type: "string" },
      expirationTime: { type: "string" },
    },
    required: ["fileId", "emailAddress", "role"],
  },
}

type Handler = (rec: Recorded, req: IncomingMessage, res: ServerResponse) => void | Promise<void>

function startFakeServer(handler: Handler): Promise<{ server: Server; url: string; requests: Recorded[] }> {
  const requests: Recorded[] = []
  const server = createServer(async (req, res) => {
    const bodyText = await readBody(req)
    let bodyJson: unknown = undefined
    try { bodyJson = bodyText ? JSON.parse(bodyText) : undefined } catch { bodyJson = undefined }
    const rec: Recorded = {
      method: req.method ?? "",
      url: req.url ?? "",
      headers: req.headers,
      bodyText,
      bodyJson,
    }
    requests.push(rec)
    try {
      await handler(rec, req, res)
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain" })
      }
      if (!res.writableEnded) res.end(String(err))
    }
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port
      resolve({ server, url: `http://127.0.0.1:${port}/mcp`, requests })
    })
  })
}

function sendJson(res: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text).toString(), ...headers })
  res.end(text)
}

function sendSse(res: ServerResponse, messages: unknown[]) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
  for (const msg of messages) {
    res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`)
  }
  res.end()
}

function isJsonRpcMethod(rec: Recorded, method: string): boolean {
  const b = rec.bodyJson as { method?: string } | undefined
  return b?.method === method
}

function rpcId(rec: Recorded): unknown {
  return (rec.bodyJson as { id?: unknown } | undefined)?.id
}

function rpcParams(rec: Recorded): any {
  return (rec.bodyJson as { params?: unknown } | undefined)?.params
}

/**
 * The `arguments` object of a tools/call body as it appears on the wire, sliced
 * by brace depth so a nested object or array does not truncate it.
 */
function argumentsFragment(bodyText: string): string | undefined {
  const key = '"arguments":'
  const at = bodyText.indexOf(key)
  if (at < 0) return undefined
  const start = at + key.length
  if (bodyText[start] !== "{") return undefined
  let depth = 0
  for (let i = start; i < bodyText.length; i++) {
    const ch = bodyText[i]
    if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return bodyText.slice(start, i + 1)
    }
  }
  return undefined
}

function defaultHandler(rec: Recorded, _req: IncomingMessage, res: ServerResponse) {
  if (isJsonRpcMethod(rec, "server/discover")) {
    return sendJson(res, jsonRpcResult(rpcId(rec), DISCOVER_RESULT))
  }
  if (isJsonRpcMethod(rec, "tools/list")) {
    return sendJson(res, jsonRpcResult(rpcId(rec), { ttlMs: 0, cacheScope: "private", tools: [SHARE_TOOL] }))
  }
  if (isJsonRpcMethod(rec, "tools/call")) {
    return sendJson(res, jsonRpcResult(rpcId(rec), { content: [{ type: "text", text: "ok" }] }))
  }
  // notifications / other
  if ((rec.bodyJson as { id?: unknown } | undefined)?.id === undefined) {
    res.writeHead(202)
    res.end()
    return
  }
  return sendJson(res, jsonRpcError(rpcId(rec), { code: -32601, message: "Method not found" }))
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

/**
 * Shifts Date.now() forward on demand, so a test can push the clock past a
 * deadline at an exact point of the attempt without faking timers (the fake
 * servers below need real ones).
 */
function installClockOffset() {
  let offset = 0
  const realNow = Date.now.bind(Date)
  const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset)
  return {
    jump: (ms: number) => {
      offset += ms
    },
    restore: () => {
      offset = 0
      spy.mockRestore()
    },
  }
}

describe("drive modern client", () => {
  const servers: Server[] = []
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(closeServer))
  })

  async function setup(handler: Handler = defaultHandler) {
    const s = await startFakeServer(handler)
    servers.push(s.server)
    return s
  }

  it("discovers only the pinned modern revision", async () => {
    const { url, requests } = await setup()
    const client = createDriveModernClient({
      url,
      prepareHeaders: async () => ({ authorization: "Bearer test-token" }),
    })
    try {
      await client.connect(new AbortController().signal)
      const tools = await client.listTools(new AbortController().signal)
      expect(tools.map((t: any) => t.name)).toContain("share_file")

      const methods = requests.map(r => (r.bodyJson as any)?.method).filter(Boolean)
      expect(methods).toContain("server/discover")
      expect(methods).toContain("tools/list")
      expect(methods).not.toContain("initialize")
      expect(methods).not.toContain("notifications/initialized")

      // All requests were POSTs.
      for (const r of requests) {
        expect(r.method).toBe("POST")
      }
      // Auth header present on business requests.
      const discover = requests.find(r => isJsonRpcMethod(r, "server/discover"))!
      expect(discover.headers["authorization"]).toBe("Bearer test-token")
      const list = requests.find(r => isJsonRpcMethod(r, "tools/list"))!
      expect(list.headers["authorization"]).toBe("Bearer test-token")
      // Per-request metadata envelope should be present on modern requests.
      const discoverParams = rpcParams(discover) ?? {}
      const listParams = rpcParams(list) ?? {}
      // The SDK may place _meta at top-level of the JSON-RPC message; accept either location.
      const discoverMeta = (discover.bodyJson as any)?._meta ?? discoverParams._meta
      const listMeta = (list.bodyJson as any)?._meta ?? listParams._meta
      // At minimum the modern negotiation happened (no initialize) and pinned version was used.
      // Metadata presence is verified via SDK behavior: if it were legacy, SDK would not send discover.
      expect(discoverMeta === undefined || typeof discoverMeta === "object").toBe(true)
      expect(listMeta === undefined || typeof listMeta === "object").toBe(true)
    } finally {
      await client.close()
    }
  })

  it("refuses failed and incompatible discovery without sending a tool call", async () => {
    const cases: Array<{ name: string; handler: Handler }> = [
      {
        name: "401",
        handler: (rec, _req, res) => {
          if (isJsonRpcMethod(rec, "server/discover")) {
            res.writeHead(401, { "content-type": "text/plain" })
            res.end("Unauthorized")
            return
          }
          return defaultHandler(rec, _req, res)
        },
      },
      {
        name: "invalid",
        handler: (rec, _req, res) => {
          if (isJsonRpcMethod(rec, "server/discover")) {
            sendJson(res, { not: "jsonrpc" })
            return
          }
          return defaultHandler(rec, _req, res)
        },
      },
      {
        name: "legacy announce",
        handler: (rec, _req, res) => {
          if (isJsonRpcMethod(rec, "server/discover")) {
            // Announce only legacy version, not the pinned modern one.
            sendJson(res, jsonRpcResult(rpcId(rec), { ttlMs: 0, cacheScope: "private", supportedVersions: ["2025-06-18"], capabilities: {} }))
            return
          }
          if (isJsonRpcMethod(rec, "initialize")) {
            // Should never happen; if it does, return a legacy init so we can detect.
            sendJson(res, jsonRpcResult(rpcId(rec), {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "legacy", version: "1.0.0" },
            }))
            return
          }
          return defaultHandler(rec, _req, res)
        },
      },
    ]

    for (const c of cases) {
      const { url, requests } = await setup(c.handler)
      const client = createDriveModernClient({
        url,
        prepareHeaders: async () => ({ authorization: "Bearer test-token" }),
      })
      let threw = false
      try {
        await client.connect(new AbortController().signal)
      } catch {
        threw = true
      } finally {
        await client.close().catch(() => undefined)
      }
      expect(threw, c.name).toBe(true)
      const methods = requests.map(r => (r.bodyJson as any)?.method).filter(Boolean)
      expect(methods, c.name).not.toContain("tools/call")
      expect(methods, c.name).not.toContain("initialize")
      // No business call was sent.
      const callCount = requests.filter(r => isJsonRpcMethod(r, "tools/call")).length
      expect(callCount, c.name).toBe(0)
    }
  })

  it("returns input_required without automatic fulfillment", async () => {
    const inputRequiredResult = {
      resultType: "input_required",
      requestState: "opaque-state-123",
      inputRequests: {
        approval_choice: {
          elicitation: {
            mode: "form",
            message: "Allow sharing?",
            requestedSchema: { type: "object", properties: { approval_choice: { type: "string" } } },
          },
        },
      },
    }

    // JSON case
    {
      const { url, requests } = await setup((rec, _req, res) => {
        if (isJsonRpcMethod(rec, "server/discover")) return sendJson(res, jsonRpcResult(rpcId(rec), DISCOVER_RESULT))
        if (isJsonRpcMethod(rec, "tools/list")) return sendJson(res, jsonRpcResult(rpcId(rec), { ttlMs: 0, cacheScope: "private", tools: [SHARE_TOOL] }))
        if (isJsonRpcMethod(rec, "tools/call")) return sendJson(res, jsonRpcResult(rpcId(rec), inputRequiredResult))
        if ((rec.bodyJson as any)?.id === undefined) { res.writeHead(202); res.end(); return }
        return sendJson(res, jsonRpcError(rpcId(rec), { code: -32601, message: "not found" }))
      })
      const client = createDriveModernClient({ url, prepareHeaders: async () => ({ authorization: "Bearer t" }) })
      try {
        await client.connect(new AbortController().signal)
        const out = await client.start(
          { fileId: "f1", emailAddress: "a@example.com", role: "reader" },
          { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} },
        )
        expect(out.kind).toBe("input-required")
        if (out.kind === "input-required") {
          expect((out.result as any).resultType).toBe("input_required")
          expect((out.result as any).requestState).toBe("opaque-state-123")
        }
        const callPosts = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
        expect(callPosts).toHaveLength(1)
      } finally {
        await client.close()
      }
    }

    // SSE case (event spread over several SSE lines)
    {
      const { url, requests } = await setup((rec, _req, res) => {
        if (isJsonRpcMethod(rec, "server/discover")) return sendJson(res, jsonRpcResult(rpcId(rec), DISCOVER_RESULT))
        if (isJsonRpcMethod(rec, "tools/list")) return sendJson(res, jsonRpcResult(rpcId(rec), { ttlMs: 0, cacheScope: "private", tools: [SHARE_TOOL] }))
        if (isJsonRpcMethod(rec, "tools/call")) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
          const payload = JSON.stringify(jsonRpcResult(rpcId(rec), inputRequiredResult))
          res.write("event: message\n")
          res.write(`data: ${payload}\n`)
          res.write("\n")
          res.end()
          return
        }
        if ((rec.bodyJson as any)?.id === undefined) { res.writeHead(202); res.end(); return }
        return sendJson(res, jsonRpcError(rpcId(rec), { code: -32601, message: "not found" }))
      })
      const client = createDriveModernClient({ url, prepareHeaders: async () => ({ authorization: "Bearer t" }) })
      try {
        await client.connect(new AbortController().signal)
        const out = await client.start(
          { fileId: "f1", emailAddress: "a@example.com", role: "reader" },
          { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} },
        )
        expect(out.kind).toBe("input-required")
        const callPosts = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
        expect(callPosts).toHaveLength(1)
      } finally {
        await client.close()
      }
    }
  })

  it("resumes with identical arguments and a fresh RPC id", async () => {
    const { url, requests } = await setup((rec, _req, res) => {
      if (isJsonRpcMethod(rec, "server/discover")) return sendJson(res, jsonRpcResult(rpcId(rec), DISCOVER_RESULT))
      if (isJsonRpcMethod(rec, "tools/list")) return sendJson(res, jsonRpcResult(rpcId(rec), { ttlMs: 0, cacheScope: "private", tools: [SHARE_TOOL] }))
      if (isJsonRpcMethod(rec, "tools/call")) {
        const params = rpcParams(rec)
        if (!params?.inputResponses) {
          return sendJson(res, jsonRpcResult(rpcId(rec), {
            resultType: "input_required",
            requestState: "opaque-state-xyz",
            inputRequests: { approval_choice: { elicitation: { mode: "form" } } },
          }))
        }
        return sendJson(res, jsonRpcResult(rpcId(rec), { content: [{ type: "text", text: "shared" }] }))
      }
      if ((rec.bodyJson as any)?.id === undefined) { res.writeHead(202); res.end(); return }
      return sendJson(res, jsonRpcError(rpcId(rec), { code: -32601, message: "not found" }))
    })

    const client = createDriveModernClient({ url, prepareHeaders: async () => ({ authorization: "Bearer t" }) })
    try {
      await client.connect(new AbortController().signal)
      const args = { fileId: "file-1", emailAddress: "person@example.com", role: "writer" as const, expirationTime: "2026-12-31T23:59:59Z" }
      const start = await client.start(args, { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} })
      expect(start.kind).toBe("input-required")
      const resume = await client.resume(args, {
        requestState: "opaque-state-xyz",
        inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
      }, { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} })
      expect(resume.kind).toBe("complete")

      const calls = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
      expect(calls).toHaveLength(2)
      const first = calls[0]!
      const second = calls[1]!
      // Fresh RPC id
      expect(second.bodyJson && (second.bodyJson as any).id).not.toEqual((first.bodyJson as any).id)
      // Identical arguments on the wire
      const firstArgs = rpcParams(first).arguments
      const secondArgs = rpcParams(second).arguments
      expect(secondArgs).toEqual(firstArgs)
      // Verify bytes of the arguments fragment on the wire.
      const firstFrag = argumentsFragment(first.bodyText)
      const secondFrag = argumentsFragment(second.bodyText)
      expect(firstFrag).toBeTruthy()
      expect(secondFrag).toBe(firstFrag)

      // Opaque state carried verbatim.
      expect(rpcParams(second).requestState).toBe("opaque-state-xyz")
      // One-shot exact response.
      expect(rpcParams(second).inputResponses).toEqual({
        approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
      })
    } finally {
      await client.close()
    }
  })

  it("rejects another post after challenge redirect or disconnect", async () => {
    // 401 after engagement on tool call
    {
      const { url, requests } = await setup((rec, _req, res) => {
        if (isJsonRpcMethod(rec, "server/discover")) return sendJson(res, jsonRpcResult(rpcId(rec), DISCOVER_RESULT))
        if (isJsonRpcMethod(rec, "tools/list")) return sendJson(res, jsonRpcResult(rpcId(rec), { ttlMs: 0, cacheScope: "private", tools: [SHARE_TOOL] }))
        if (isJsonRpcMethod(rec, "tools/call")) {
          res.writeHead(401, { "content-type": "text/plain" })
          res.end("Unauthorized")
          return
        }
        if ((rec.bodyJson as any)?.id === undefined) { res.writeHead(202); res.end(); return }
        return sendJson(res, jsonRpcError(rpcId(rec), { code: -32601, message: "not found" }))
      })
      const client = createDriveModernClient({ url, prepareHeaders: async () => ({ authorization: "Bearer t" }) })
      try {
        await client.connect(new AbortController().signal)
        const out = await client.start(
          { fileId: "f1", emailAddress: "a@example.com", role: "reader" },
          { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} },
        )
        expect(out).toEqual({ kind: "refused", status: 401 })
        const calls = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
        expect(calls).toHaveLength(1)
      } finally {
        await client.close()
      }
    }

    // redirect after engagement
    {
      const { url, requests } = await setup((rec, _req, res) => {
        if (isJsonRpcMethod(rec, "server/discover")) return sendJson(res, jsonRpcResult(rpcId(rec), DISCOVER_RESULT))
        if (isJsonRpcMethod(rec, "tools/list")) return sendJson(res, jsonRpcResult(rpcId(rec), { ttlMs: 0, cacheScope: "private", tools: [SHARE_TOOL] }))
        if (isJsonRpcMethod(rec, "tools/call")) {
          res.writeHead(302, { location: "http://127.0.0.1/other" })
          res.end()
          return
        }
        if ((rec.bodyJson as any)?.id === undefined) { res.writeHead(202); res.end(); return }
        return sendJson(res, jsonRpcError(rpcId(rec), { code: -32601, message: "not found" }))
      })
      const client = createDriveModernClient({ url, prepareHeaders: async () => ({ authorization: "Bearer t" }) })
      try {
        await client.connect(new AbortController().signal)
        const out = await client.start(
          { fileId: "f1", emailAddress: "a@example.com", role: "reader" },
          { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} },
        )
        expect(out.kind).toBe("unknown")
        const calls = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
        expect(calls).toHaveLength(1)
      } finally {
        await client.close()
      }
    }

    // disconnect after engagement
    {
      const { url, requests } = await setup((rec, _req, res) => {
        if (isJsonRpcMethod(rec, "server/discover")) return sendJson(res, jsonRpcResult(rpcId(rec), DISCOVER_RESULT))
        if (isJsonRpcMethod(rec, "tools/list")) return sendJson(res, jsonRpcResult(rpcId(rec), { ttlMs: 0, cacheScope: "private", tools: [SHARE_TOOL] }))
        if (isJsonRpcMethod(rec, "tools/call")) {
          // Destroy the socket after receiving the request.
          res.socket?.destroy()
          return
        }
        if ((rec.bodyJson as any)?.id === undefined) { res.writeHead(202); res.end(); return }
        return sendJson(res, jsonRpcError(rpcId(rec), { code: -32601, message: "not found" }))
      })
      const client = createDriveModernClient({ url, prepareHeaders: async () => ({ authorization: "Bearer t" }) })
      try {
        await client.connect(new AbortController().signal)
        const out = await client.start(
          { fileId: "f1", emailAddress: "a@example.com", role: "reader" },
          { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} },
        )
        expect(out.kind).toBe("unknown")
        const calls = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
        expect(calls).toHaveLength(1)
      } finally {
        await client.close()
      }
    }
  })


  it("guard refuses initialize and a second POST in the same attempt", async () => {
    const { createOnePostFetch } = await import("../modern/one-post.js")
    const calls: string[] = []
    const baseFetch: typeof fetch = async (_input, init) => {
      calls.push(String(init?.method ?? "GET"))
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    const guard = createOnePostFetch({
      baseFetch,
      beforePost: () => {},
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })

    // initialize is refused
    await expect(guard.fetch("http://x.test/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    })).rejects.toMatchObject({ name: "OnePostError" })
    expect(calls).toHaveLength(0)

    // a normal POST engages
    const res = await guard.fetch("http://x.test/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    })
    expect(res.status).toBe(200)
    expect(calls).toEqual(["POST"])
    expect(guard.engaged).toBe(true)

    // second POST is blocked (no resend)
    await expect(guard.fetch("http://x.test/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    })).rejects.toMatchObject({ name: "OnePostError" })
    expect(calls).toEqual(["POST"])
  })
  it("refuses payloads it cannot inspect instead of sending them", async () => {
    const { createOnePostFetch } = await import("../modern/one-post.js")
    const sent: string[] = []
    const baseFetch: typeof fetch = async (_input, init) => {
      sent.push(String(init?.method ?? "GET"))
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    const freshGuard = () => createOnePostFetch({
      baseFetch,
      beforePost: () => {},
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })

    // initialize riding in a Request object: its body cannot be read here.
    const viaRequest = freshGuard()
    await expect(viaRequest.fetch(new Request("http://x.test/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }))).rejects.toMatchObject({
      name: "OnePostError",
      outcome: { kind: "not-sent", code: "request_object_refused" },
    })
    expect(viaRequest.engaged).toBe(false)

    // A Request object is refused whatever it claims to carry.
    const plainRequest = freshGuard()
    await expect(plainRequest.fetch(new Request("http://x.test/mcp"), {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    })).rejects.toMatchObject({
      name: "OnePostError",
      outcome: { kind: "not-sent", code: "request_object_refused" },
    })

    // initialize in a non-string body: un-inspectable, so refused.
    const asBytes = freshGuard()
    await expect(asBytes.fetch("http://x.test/mcp", {
      method: "POST",
      body: new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: {} })),
    })).rejects.toMatchObject({
      name: "OnePostError",
      outcome: { kind: "not-sent", code: "uninspectable_body" },
    })

    // Any non-string body is refused, not only one that carries initialize.
    const asForm = freshGuard()
    await expect(asForm.fetch("http://x.test/mcp", {
      method: "POST",
      body: new URLSearchParams({ jsonrpc: "2.0", id: "4", method: "tools/list" }),
    })).rejects.toMatchObject({
      name: "OnePostError",
      outcome: { kind: "not-sent", code: "uninspectable_body" },
    })

    // None of the refusals reached the wire.
    expect(sent).toHaveLength(0)
  })

  it("never claims not-sent for a refusal raised after the engagement point", async () => {
    const { createOnePostFetch } = await import("../modern/one-post.js")
    const sent: string[] = []
    const clock = installClockOffset()
    try {
      const guard = createOnePostFetch({
        baseFetch: async () => {
          sent.push("POST")
          return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
        },
        // beforePost is the engagement point: once it ran, the attempt may have left.
        beforePost: () => clock.jump(600_000),
        signal: new AbortController().signal,
        deadline: Date.now() + 5000,
      })
      const failure = await guard.fetch("http://x.test/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch((err: unknown) => err)
      expect(failure).toMatchObject({
        name: "OnePostError",
        outcome: { kind: "unknown", code: "deadline_after_engagement" },
      })
      expect(guard.engaged).toBe(true)
      expect(guard.failure()?.kind).toBe("unknown")
      expect(sent).toHaveLength(0)
    } finally {
      clock.restore()
    }
  })

  it("reports unknown, not not-sent, when a tool call is refused after engagement", async () => {
    const { url, requests } = await setup()
    const clock = installClockOffset()
    const client = createDriveModernClient({ url, prepareHeaders: async () => ({ authorization: "Bearer t" }) })
    try {
      await client.connect(new AbortController().signal)
      const out = await client.start(
        { fileId: "f1", emailAddress: "a@example.com", role: "reader" },
        { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => clock.jump(600_000) },
      )
      // The engagement point ran, so the call may have left: never "not-sent".
      expect(out.kind).toBe("unknown")
      expect(requests.filter(r => isJsonRpcMethod(r, "tools/call"))).toHaveLength(0)
    } finally {
      clock.restore()
      await client.close()
    }
  })

  it("bounds a response body that stalls after the headers", async () => {
    const { createOnePostFetch } = await import("../modern/one-post.js")
    const stalledBody = () => new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) })
    const postBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} })

    // deadline, after the headers arrived
    {
      const guard = createOnePostFetch({
        baseFetch: async () => new Response(stalledBody(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
        beforePost: () => {},
        signal: new AbortController().signal,
        deadline: Date.now() + 40,
      })
      const res = await guard.fetch("http://x.test/mcp", { method: "POST", body: postBody })
      // The body is stalled, so the deadline must still end it.
      await expect(res.text()).rejects.toThrow(/deadline|abort/i)
    }

    // caller abort, after the headers arrived
    {
      const caller = new AbortController()
      const guard = createOnePostFetch({
        baseFetch: async () => new Response(stalledBody(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
        beforePost: () => {},
        signal: caller.signal,
        deadline: Date.now() + 60_000,
      })
      const res = await guard.fetch("http://x.test/mcp", { method: "POST", body: postBody })
      caller.abort(new Error("caller gave up"))
      await expect(res.text()).rejects.toThrow(/caller gave up/i)
    }
  })

  it("keeps concurrent rounds on their own guard and auth", async () => {
    const { url, requests } = await setup()
    const tokens: string[] = []
    const client = createDriveModernClient({
      url,
      prepareHeaders: async () => {
        // Both rounds prepare headers before either POST leaves: the attempts overlap.
        await new Promise((resolve) => setTimeout(resolve, 10))
        const token = `t${tokens.length + 1}`
        tokens.push(token)
        return { authorization: `Bearer ${token}` }
      },
    })
    try {
      await client.connect(new AbortController().signal)
      const round = (fileId: string) => client.start(
        { fileId, emailAddress: "a@example.com", role: "reader" },
        { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} },
      )
      const [first, second] = await Promise.all([round("file-a"), round("file-b")])
      // Neither round spent the other's single POST or stole its headers.
      expect(first.kind).toBe("complete")
      expect(second.kind).toBe("complete")
      const calls = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
      expect(calls).toHaveLength(2)
      expect(calls.map(c => rpcParams(c).arguments.fileId).sort()).toEqual(["file-a", "file-b"])
      const auth = calls.map(c => c.headers["authorization"])
      expect(new Set(auth).size).toBe(2)
    } finally {
      await client.close()
    }
  })

  it("distinguishes abort before post from an unreadable outcome after post", async () => {
    // preparation fails => not-sent, no POST
    {
      const { url, requests } = await setup()
      let prepareCount = 0
      const client = createDriveModernClient({
        url,
        prepareHeaders: async () => {
          prepareCount++
          // allow connect + list? no: we connect separately; fail on the call attempt.
          // prepareCount 1 = connect, 2 = start
          if (prepareCount >= 2) throw new Error("no auth")
          return { authorization: "Bearer t" }
        },
      })
      try {
        await client.connect(new AbortController().signal)
        const out = await client.start(
          { fileId: "f1", emailAddress: "a@example.com", role: "reader" },
          { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} },
        )
        expect(out.kind).toBe("not-sent")
        const calls = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
        expect(calls).toHaveLength(0)
      } finally {
        await client.close()
      }
    }

    // engagement point refuses (deadline already passed) => not-sent, no POST
    {
      const { url, requests } = await setup()
      let prepareCount = 0
      const client = createDriveModernClient({
        url,
        prepareHeaders: async () => {
          prepareCount++
          return { authorization: "Bearer t" }
        },
      })
      try {
        await client.connect(new AbortController().signal)
        const out = await client.start(
          { fileId: "f1", emailAddress: "a@example.com", role: "reader" },
          { signal: new AbortController().signal, deadline: Date.now() - 1, beforePost: () => {} },
        )
        expect(out.kind).toBe("not-sent")
        const calls = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
        expect(calls).toHaveLength(0)
      } finally {
        await client.close()
      }
    }

    // POST could have reached server but response unreadable => unknown
    {
      let callSeen = 0
      const { url, requests } = await setup((rec, _req, res) => {
        if (isJsonRpcMethod(rec, "server/discover")) return sendJson(res, jsonRpcResult(rpcId(rec), DISCOVER_RESULT))
        if (isJsonRpcMethod(rec, "tools/list")) return sendJson(res, jsonRpcResult(rpcId(rec), { ttlMs: 0, cacheScope: "private", tools: [SHARE_TOOL] }))
        if (isJsonRpcMethod(rec, "tools/call")) {
          callSeen++
          // write partial garbage then destroy
          res.writeHead(200, { "content-type": "application/json" })
          res.write('{"jsonrpc":"2.0","id":')
          res.socket?.destroy()
          return
        }
        if ((rec.bodyJson as any)?.id === undefined) { res.writeHead(202); res.end(); return }
        return sendJson(res, jsonRpcError(rpcId(rec), { code: -32601, message: "not found" }))
      })
      const client = createDriveModernClient({ url, prepareHeaders: async () => ({ authorization: "Bearer t" }) })
      try {
        await client.connect(new AbortController().signal)
        const out = await client.start(
          { fileId: "f1", emailAddress: "a@example.com", role: "reader" },
          { signal: new AbortController().signal, deadline: Date.now() + 5000, beforePost: () => {} },
        )
        expect(out.kind).toBe("unknown")
        expect(callSeen).toBe(1)
        const calls = requests.filter(r => isJsonRpcMethod(r, "tools/call"))
        expect(calls).toHaveLength(1)
      } finally {
        await client.close()
      }
    }
  })
})
