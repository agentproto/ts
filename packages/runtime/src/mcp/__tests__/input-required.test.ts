import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { McpProxyRegistry } from "../proxy.js"
import { IMPORTED_MCPS_PATH, saveImportedMcps, type ImportedMcpEntry } from "../imports.js"
import { buildInputResponses, handleInputRequired, parseInputRequired } from "../input-required.js"

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

type Json = Record<string, unknown>

function jsonRpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result }
}

function startInputRequiredServer() {
  const calls: Json[] = []
  let mode: "input_required" | "plain" = "input_required"
  const requestState = "STATE_ABC_123"
  const question = "Allow sharing the selected file?"

  const server: Server = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return }
    const body = JSON.parse((await readBody(req)) || "null") as Json
    const method = body.method as string
    const id = body.id
    if (id === undefined) { res.writeHead(202).end(); return } // notification
    if (method === "initialize") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jsonRpcResult(id, {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "filesvc", version: "0.0.0" },
      })))
      return
    }
    if (method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jsonRpcResult(id, {
        tools: [{ name: "share_file", description: "Share a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
      })))
      return
    }
    if (method === "tools/call") {
      const params = (body.params ?? {}) as Json
      calls.push(params)
      if (mode === "plain") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jsonRpcResult(id, {
          content: [{ type: "text", text: "shared" }],
        })))
        return
      }
      const hasResponse = params.requestState !== undefined || params.inputResponses !== undefined
      if (!hasResponse) {
        // Google-style approval_choice form (one-time + persistent choices).
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jsonRpcResult(id, {
          resultType: "input_required",
          requestState,
          inputRequests: {
            approval_choice: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: question,
                requestedSchema: {
                  type: "object",
                  required: ["approval_choice"],
                  properties: {
                    approval_choice: {
                      type: "string",
                      title: "Allow this action?",
                      enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                      enumNames: ["Allow once", "Always allow this tool", "Don't allow"],
                    },
                  },
                },
              },
            },
          },
        })))
        return
      }
      // Retry: execute only when the answer is a valid accept with intact state.
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jsonRpcResult(id, {
        content: [{ type: "text", text: "shared" }],
        _seen: { requestState: params.requestState, inputResponses: params.inputResponses },
      })))
      return
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }))
  })

  return {
    server,
    calls,
    requestState,
    question,
    setMode(m: "input_required" | "plain") { mode = m },
  }
}

function fakeEngine(decision: "approved" | "denied" | "expired") {
  const requests: any[] = []
  return {
    requests,
    engine: {
      request: (input: any) => {
        const record = { id: `ap_${requests.length + 1}`, status: "pending", ...input }
        requests.push(input)
        return record
      },
      wait: async () => ({ status: decision }),
      consume: vi.fn(() => ({ id: "ap_1" })),
    },
  }
}

describe("MCP input_required relay (MRTR)", () => {
  let home: string
  let srv: ReturnType<typeof startInputRequiredServer>
  let url: string

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "mcp-input-required-"))
    vi.stubEnv("AGENTPROTO_HOME", home)
    srv = startInputRequiredServer()
    await new Promise<void>(r => srv.server.listen(0, "127.0.0.1", () => r()))
    url = `http://127.0.0.1:${(srv.server.address() as AddressInfo).port}/mcp`
    const entry: ImportedMcpEntry = {
      id: "manual:test:filesvc",
      alias: "filesvc",
      addedAt: "2026-01-01T00:00:00.000Z",
      snapshot: { id: "manual:test:filesvc", source: "workspace", scope: "manual", name: "filesvc", type: "http", url },
      resolve: "snapshot",
    }
    await saveImportedMcps({ version: 1, imports: [entry] }, IMPORTED_MCPS_PATH())
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    srv.server.closeAllConnections?.()
    await new Promise<void>(r => srv.server.close(() => r()))
    await rm(home, { recursive: true, force: true })
  })

  it("accept executes the action exactly once and replays requestState intact", async () => {
    const { engine, requests } = fakeEngine("approved")
    const reg = new McpProxyRegistry()
    reg.setInputRequiredEngine(engine as any)

    const out = await reg.callTool("filesvc", "share_file", { path: "/tmp/a.txt" })
    expect(out.ok).toBe(true)

    // One initial question + one replay = exactly one execution (the replay).
    expect(srv.calls).toHaveLength(2)
    expect(srv.calls[0]).toMatchObject({ name: "share_file", arguments: { path: "/tmp/a.txt" } })
    expect(srv.calls[0]).not.toHaveProperty("requestState")

    // Replay: same call, same arguments, requestState unchanged.
    expect(srv.calls[1]).toMatchObject({
      name: "share_file",
      arguments: { path: "/tmp/a.txt" },
      requestState: srv.requestState,
    })
    // Google form: accept with content.approval_choice = ALLOW_ONCE (never persistent).
    expect(srv.calls[1].inputResponses).toEqual({
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
    })

    // The human saw the service's exact message, marked as coming from the service.
    expect(requests).toHaveLength(1)
    expect(requests[0].preview.serviceMessage).toBe(srv.question)
    expect(requests[0].preview.source).toBe("imported-mcp-service")
    expect(requests[0].title).toContain("filesvc")
    // Point 1: requestState must not be stored in approval payload/preview.
    expect(JSON.stringify(requests[0])).not.toContain(srv.requestState)
    expect(requests[0].payload.requestState).toBeUndefined()
    expect(requests[0].payload.continuationId).toEqual(expect.any(String))
  })

  it("deny executes nothing", async () => {
    const { engine, requests } = fakeEngine("denied")
    const reg = new McpProxyRegistry()
    reg.setInputRequiredEngine(engine as any)

    const out = await reg.callTool("filesvc", "share_file", { path: "/tmp/a.txt" })
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.error).toMatch(/denied|not answered/i)

    expect(srv.calls).toHaveLength(1) // only the initial call, no replay
    expect(requests).toHaveLength(1)
  })

  it("expiry executes nothing", async () => {
    const { engine } = fakeEngine("expired")
    const reg = new McpProxyRegistry()
    reg.setInputRequiredEngine(engine as any)

    const out = await reg.callTool("filesvc", "share_file", { path: "/tmp/a.txt" })
    expect(out.ok).toBe(false)
    expect(srv.calls).toHaveLength(1)
  })

  it("a plain response is unchanged", async () => {
    srv.setMode("plain")
    const reg = new McpProxyRegistry()
    const out = await reg.callTool("filesvc", "share_file", { path: "/tmp/a.txt" })
    expect(out.ok).toBe(true)
    if (out.ok) expect((out.result as any).content[0].text).toBe("shared")
    expect(srv.calls).toHaveLength(1)
  })

  it("refuses when there is no engine (agent cannot answer on its own)", async () => {
    const reg = new McpProxyRegistry()
    // no setInputRequiredEngine -> no path to answer
    const out = await reg.callTool("filesvc", "share_file", { path: "/tmp/a.txt" })
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.error).toMatch(/cannot be answered|no approvals engine/i)
    expect(srv.calls).toHaveLength(1) // nothing executed/replayed
  })

  it("refuses repeated input_required questions", async () => {
    // Server always asks again, even after a replay.
    const calls: any[] = []
    const server: Server = createServer(async (req, res) => {
      if (req.method !== "POST") { res.writeHead(405).end(); return }
      const body = JSON.parse((await readBody(req)) || "null") as any
      const id = body.id
      if (id === undefined) { res.writeHead(202).end(); return }
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jsonRpcResult(id, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "filesvc", version: "0.0.0" } }))); return
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jsonRpcResult(id, { tools: [{ name: "share_file", inputSchema: { type: "object" } }] }))); return
      }
      if (body.method === "tools/call") {
        calls.push(body.params)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(jsonRpcResult(id, {
          resultType: "input_required",
          requestState: `STATE_${calls.length}`,
          inputRequests: { approval_choice: { method: "elicitation/create", params: { mode: "form", title: "Confirm", message: "Again?", requestedSchema: { type: "object", properties: { approval_choice: { type: "string", enum: ["ALLOW_ONCE","DENY_ONCE"], enumNames: ["Allow once","Deny once"] } }, required: ["approval_choice"] } } } },
        }))); return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()))
    const u = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
    const entry: ImportedMcpEntry = { id: "manual:test:loop", alias: "loop", addedAt: "2026-01-01T00:00:00.000Z", snapshot: { id: "manual:test:loop", source: "workspace", scope: "manual", name: "loop", type: "http", url: u }, resolve: "snapshot" }
    await saveImportedMcps({ version: 1, imports: [entry] }, IMPORTED_MCPS_PATH())
    const { engine } = fakeEngine("approved")
    const reg = new McpProxyRegistry()
    reg.setInputRequiredEngine(engine as any)
    const out = await reg.callTool("loop", "share_file", { path: "/tmp/a.txt" })
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.error).toMatch(/repeated|refused/i)
    // first call + one replay only, then stopped
    expect(calls).toHaveLength(2)
    server.closeAllConnections?.()
    await new Promise<void>(r => server.close(() => r()))
  })
})

describe("parseInputRequired / handleInputRequired", () => {
  it("rejects malformed or unanswerable shapes (no execution)", async () => {
    const bad: unknown[] = [
      { resultType: "input_required" }, // missing requestState
      { resultType: "input_required", requestState: "s", inputRequests: {} },
      { resultType: "input_required", requestState: "s", inputRequests: { a: { method: "elicitation/create", params: { message: "x" } }, b: { method: "elicitation/create", params: { message: "y" } } } },
      { resultType: "input_required", requestState: "s", inputRequests: { a: { method: "sampling/createMessage", params: { message: "x" } } } },
      { resultType: "input_required", requestState: "s", inputRequests: { a: { method: "elicitation/create", params: { mode: "url", message: "x", url: "https://x.test" } } } },
      { resultType: "input_required", requestState: "s", inputRequests: { a: { method: "elicitation/create", params: { message: "x", requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } } } },
    ]
    for (const r of bad) {
      const res = await handleInputRequired({ request: () => ({}) as any, wait: async () => ({}) as any, consume: () => ({}) as any, cancel: () => ({}) as any, get: () => undefined as any }, { alias: "a", toolName: "t", args: {}, requester: { operator: true } }, r)
      expect(res.handled).toBe(true)
      if (res.handled) expect(res.ok).toBe(false)
    }
  })

  it("ignores ordinary results", async () => {
    const res = await handleInputRequired(undefined, { alias: "a", toolName: "t", args: {}, requester: { operator: true } }, { content: [{ type: "text", text: "hi" }] })
    expect(res.handled).toBe(false)
  })

  it("builds Google approval_choice responses (one-time only) and keeps the request key", () => {
    const parsed = parseInputRequired({
      resultType: "input_required",
      requestState: "S",
      inputRequests: {
        approval_choice: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "m",
            requestedSchema: {
              type: "object",
              required: ["approval_choice"],
              properties: {
                approval_choice: {
                  type: "string",
                  title: "Allow?",
                  enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                  enumNames: ["Allow once", "Always allow this tool", "Don't allow"],
                },
              },
            },
          },
        },
      },
    }) as any
    expect(parsed.ok).toBe(true)
    expect(buildInputResponses(parsed.value, "deny")).toEqual({
      approval_choice: { action: "accept", content: { approval_choice: "DENY_ONCE" } },
    })
    expect(buildInputResponses(parsed.value, "allow_once")).toEqual({
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
    })
  })

  it("rejects schemas that would change scope or cannot be represented (no persistent choice sent)", async () => {
    const bad: unknown[] = [
      { resultType: "input_required", requestState: "s", inputRequests: { a: { method: "elicitation/create", params: { mode: "form", message: "x", requestedSchema: { type: "object", required: ["approval_choice", "other"], properties: { approval_choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] }, other: { type: "string" } } } } } } },
      { resultType: "input_required", requestState: "s", inputRequests: { a: { method: "elicitation/create", params: { mode: "form", message: "x", requestedSchema: { type: "object", required: ["approval_choice"], properties: { approval_choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] }, extra: { type: "string" } } } } } } },
      { resultType: "input_required", requestState: "s", inputRequests: { a: { method: "elicitation/create", params: { mode: "form", message: "x", requestedSchema: { type: "object", properties: { approval_choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } } } } } } }, // optional (missing required)
    ]
    for (const r of bad) {
      const res = await handleInputRequired({ request: () => ({}) as any, wait: async () => ({}) as any, consume: () => ({}) as any, cancel: () => ({}) as any, get: () => undefined as any }, { alias: "a", toolName: "t", args: {}, requester: { operator: true } }, r)
      expect(res.handled).toBe(true)
      if (res.handled) expect(res.ok).toBe(false)
    }
  })
})
