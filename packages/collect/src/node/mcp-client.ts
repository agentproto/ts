/**
 * Minimal MCP client over streamable HTTP, Node built-ins only.
 *
 * - `initialize`, `notifications/initialized`, `tools/list`, `tools/call`.
 * - Replies are plain JSON or `text/event-stream` (`event: message\ndata: {...}`).
 * - `Mcp-Session-Id` is sent back when the server gives one; a server that
 *   never does is used statelessly.
 * - Every call has a timeout and honours an `AbortSignal`.
 * - Failures are `McpError`s with a `kind`; header values never appear in a message.
 */

export type McpErrorKind = "http" | "rpc" | "protocol" | "timeout" | "aborted" | "network"

export class McpError extends Error {
  readonly code: number | undefined
  readonly data: unknown
  constructor(
    readonly kind: McpErrorKind,
    message: string,
    options: { code?: number; data?: unknown; origin?: unknown } = {},
  ) {
    super(message, options.origin === undefined ? undefined : { cause: options.origin })
    this.name = "McpError"
    this.code = options.code
    this.data = options.data
  }
}

export interface McpTool {
  name: string
  description?: string
  inputSchema?: unknown
}

export interface McpContentBlock {
  type: string
  text?: string
  [key: string]: unknown
}

export interface McpToolResult {
  content?: McpContentBlock[]
  structuredContent?: unknown
  isError?: boolean
}

export interface McpCallOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface McpClientOptions {
  /** Streamable-HTTP endpoint, e.g. `http://127.0.0.1:3000/mcp`. */
  endpoint: string
  /** Extra headers on every request (authentication). Never logged. */
  headers?: Record<string, string>
  /** Defaults to `2025-06-18`. */
  protocolVersion?: string
  /** Per request; defaults to 30 000 ms. */
  timeoutMs?: number
  /** Aborts every request of this client. */
  signal?: AbortSignal
  clientInfo?: { name: string; version: string }
  /** Replaces the global `fetch` (tests, proxies). */
  fetch?: typeof fetch
}

export interface McpClient {
  /** Handshake. Called by the other methods when needed; calling it twice is harmless. */
  initialize(options?: McpCallOptions): Promise<void>
  listTools(options?: McpCallOptions): Promise<McpTool[]>
  callTool(name: string, args?: Record<string, unknown>, options?: McpCallOptions): Promise<McpToolResult>
  /** Ends the session when the server gave one. Best effort, never throws. */
  close(): Promise<void>
  /** Session id the server assigned, if any. */
  readonly sessionId: string | undefined
}

export const DEFAULT_PROTOCOL_VERSION = "2025-06-18"
const DEFAULT_TIMEOUT_MS = 30_000

interface RpcMessage {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
  method?: string
}

/** Messages carried by one SSE body: the `data` of every event, joined per event. */
export function parseSseMessages(text: string): RpcMessage[] {
  const out: RpcMessage[] = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data: string[] = []
    let event = "message"
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(":")) continue
      const m = /^([^:]*):? ?(.*)$/.exec(line)
      if (!m) continue
      if (m[1] === "event") event = m[2]!
      else if (m[1] === "data") data.push(m[2]!)
    }
    if (event !== "message" || data.length === 0) continue
    try {
      out.push(JSON.parse(data.join("\n")) as RpcMessage)
    } catch {
      // not JSON: ignore the event
    }
  }
  return out
}

export function createMcpClient(options: McpClientOptions): McpClient {
  const doFetch = options.fetch ?? fetch
  const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION
  const defaultTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let nextId = 0
  let sessionId: string | undefined
  let ready: Promise<void> | undefined

  async function post(body: unknown, call: McpCallOptions, expectResponse: boolean): Promise<RpcMessage | undefined> {
    const timeoutMs = call.timeoutMs ?? defaultTimeout
    const timeout = AbortSignal.timeout(timeoutMs)
    const signals = [timeout, options.signal, call.signal].filter((s): s is AbortSignal => s !== undefined)
    const signal = AbortSignal.any(signals)
    const method = (body as { method?: string }).method ?? "request"
    const fail = (e: unknown): never => {
      if (e instanceof McpError) throw e
      if (timeout.aborted) throw new McpError("timeout", `${method}: no reply within ${timeoutMs} ms`, { origin: e })
      if (signal.aborted) throw new McpError("aborted", `${method}: aborted`, { origin: e })
      throw new McpError("network", `${method}: ${e instanceof Error ? e.message : String(e)}`, { origin: e })
    }
    try {
      const res = await doFetch(options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": protocolVersion,
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          ...options.headers,
        },
        body: JSON.stringify(body),
        signal,
      })
      const sid = res.headers.get("mcp-session-id")
      if (sid) sessionId = sid
      if (!expectResponse) {
        await res.arrayBuffer().catch(() => undefined)
        if (!res.ok) throw new McpError("http", `${method}: HTTP ${res.status}`, { code: res.status })
        return undefined
      }
      const id = (body as { id: number }).id
      if (res.ok && res.headers.get("content-type")?.includes("text/event-stream") && res.body) {
        // The server may keep the stream open after its reply: stop at the message that answers this request.
        const reply = await readReply(res.body, id)
        if (!reply) throw new McpError("protocol", `${method}: the reply carries no message for request ${id}`)
        if (reply.error) throw rpcError(method, reply.error)
        return reply
      }
      const text = await res.text()
      if (!res.ok) {
        // A JSON-RPC error body is more useful than the status line.
        const rpc = tryMessages(text, res.headers.get("content-type")).find((m) => m.error)
        if (rpc?.error) throw rpcError(method, rpc.error)
        throw new McpError("http", `${method}: HTTP ${res.status}`, { code: res.status })
      }
      const messages = tryMessages(text, res.headers.get("content-type"))
      const reply = messages.find((m) => m.id === id)
      if (!reply) throw new McpError("protocol", `${method}: the reply carries no message for request ${id}`)
      if (reply.error) throw rpcError(method, reply.error)
      return reply
    } catch (e) {
      return fail(e)
    }
  }

  /** Read an SSE body until the message with `id` is complete, then drop the rest of the stream. */
  async function readReply(stream: ReadableStream<Uint8Array>, id: number): Promise<RpcMessage | undefined> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (value) buffer += decoder.decode(value, { stream: true })
        // Only complete events (up to the last blank line) are parsed.
        const cut = Math.max(buffer.lastIndexOf("\n\n"), buffer.lastIndexOf("\r\n\r\n"))
        const found = parseSseMessages(done ? buffer : buffer.slice(0, cut < 0 ? 0 : cut + 2)).find((m) => m.id === id)
        if (found) return found
        if (done) return undefined
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
  }

  function tryMessages(text: string, contentType: string | null): RpcMessage[] {
    if (contentType?.includes("text/event-stream")) return parseSseMessages(text)
    try {
      const v = JSON.parse(text) as RpcMessage | RpcMessage[]
      return Array.isArray(v) ? v : [v]
    } catch {
      // Some servers label an SSE body as JSON.
      return parseSseMessages(text)
    }
  }

  function rpcError(method: string, e: NonNullable<RpcMessage["error"]>): McpError {
    return new McpError("rpc", `${method}: ${e.message ?? "JSON-RPC error"} (${e.code ?? "no code"})`, { code: e.code, data: e.data })
  }

  async function handshake(call: McpCallOptions): Promise<void> {
    await post(
      {
        jsonrpc: "2.0",
        id: ++nextId,
        method: "initialize",
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: options.clientInfo ?? { name: "agentproto-collect", version: "0.0.0" },
        },
      },
      call,
      true,
    )
    await post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }, call, false)
  }

  function initialize(call: McpCallOptions = {}): Promise<void> {
    if (!ready) {
      ready = handshake(call).catch((e) => {
        ready = undefined
        throw e
      })
    }
    return ready
  }

  /** One request; a 404 on a live session means the server forgot it: start over once. */
  async function request(method: string, params: unknown, call: McpCallOptions): Promise<unknown> {
    await initialize(call)
    const send = () => post({ jsonrpc: "2.0", id: ++nextId, method, params }, call, true)
    try {
      return (await send())?.result
    } catch (e) {
      if (e instanceof McpError && e.kind === "http" && e.code === 404 && sessionId) {
        sessionId = undefined
        ready = undefined
        await initialize(call)
        return (await send())?.result
      }
      throw e
    }
  }

  return {
    initialize,
    async listTools(call = {}) {
      const tools: McpTool[] = []
      let cursor: string | undefined
      for (let page = 0; page < 50; page++) {
        const result = (await request("tools/list", cursor ? { cursor } : {}, call)) as { tools?: McpTool[]; nextCursor?: string } | undefined
        tools.push(...(result?.tools ?? []))
        cursor = result?.nextCursor
        if (!cursor) break
      }
      return tools
    },
    async callTool(name, args = {}, call = {}) {
      const result = await request("tools/call", { name, arguments: args }, call)
      if (!result || typeof result !== "object") throw new McpError("protocol", `tools/call ${name}: empty result`)
      return result as McpToolResult
    },
    async close() {
      if (!sessionId) return
      const sid = sessionId
      sessionId = undefined
      ready = undefined
      try {
        await doFetch(options.endpoint, {
          method: "DELETE",
          headers: { "mcp-session-id": sid, "mcp-protocol-version": protocolVersion, ...options.headers },
          signal: AbortSignal.timeout(5000),
        })
      } catch {
        // best effort
      }
    },
    get sessionId() {
      return sessionId
    },
  }
}
