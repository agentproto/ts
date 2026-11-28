/**
 * Minimal MCP client over streamable HTTP, Node built-ins only.
 *
 * - `initialize`, `notifications/initialized`, `tools/list`, `tools/call`.
 * - Replies are plain JSON or `text/event-stream`. An event stream is read
 *   incrementally: complete frames are consumed once, CR, LF and CRLF line
 *   ends are accepted, and only the JSON-RPC response whose id matches the
 *   request counts. Notifications and anything else are ignored.
 * - The session id and the negotiated protocol version are taken from a
 *   successful `initialize` only, and sent back afterwards. A server that
 *   gives no session id is used statelessly. A 404 on a live session starts
 *   one serialised re-initialisation.
 * - Every call has a timeout and honours an `AbortSignal`.
 * - Every error message and data that comes from the remote side, and every
 *   tool result, is scrubbed of the configured header values (any length, raw
 *   and URL-encoded) before it leaves the client.
 */

export type McpErrorKind = "http" | "rpc" | "protocol" | "timeout" | "aborted" | "network"

export class McpError extends Error {
  /** JSON-RPC error code, when the failure is a JSON-RPC error. */
  readonly code: number | undefined
  /** HTTP status of the response the failure came with, when there was one. */
  readonly status: number | undefined
  readonly data: unknown
  constructor(
    readonly kind: McpErrorKind,
    message: string,
    options: { code?: number; status?: number; data?: unknown; origin?: unknown } = {},
  ) {
    super(message, options.origin === undefined ? undefined : { cause: options.origin })
    this.name = "McpError"
    this.code = options.code
    this.status = options.status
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
  /**
   * Ignore the client-wide signal: the call has only its own timeout (and
   * `signal`). Cleanup calls use it, so a cancelled run can still close its tabs.
   */
  detached?: boolean
}

export interface McpClientOptions {
  /** Streamable-HTTP endpoint, e.g. `http://127.0.0.1:3000/mcp`. */
  endpoint: string
  /** Extra headers on every request (authentication). Never logged; their values are scrubbed from every remote message. */
  headers?: Record<string, string>
  /** More values to scrub from remote messages. */
  redact?: string[]
  /** Defaults to `2025-06-18`. */
  protocolVersion?: string
  /** Per request; defaults to 30 000 ms. */
  timeoutMs?: number
  /** Aborts every request of this client, except detached calls. */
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
  /** Protocol version in use (the server's answer to `initialize`, else the requested one). */
  readonly protocolVersion: string
  /** The same scrubbing the client applies to remote text. */
  scrub(text: string): string
}

export const DEFAULT_PROTOCOL_VERSION = "2025-06-18"
const DEFAULT_TIMEOUT_MS = 30_000
const MARK = "[redacted]"
/** Words that name an authorization scheme, not a secret: they stay readable in messages. */
const AUTH_SCHEMES = /^(bearer|basic|digest|token|negotiate|apikey|api-key)$/i

/** Raw, URL-encoded and form-encoded forms of each value, plus each space-separated part of a long value. */
function secretForms(values: string[]): string[] {
  const forms = new Set<string>()
  const add = (v: string) => {
    if (!v) return
    forms.add(v)
    forms.add(encodeURIComponent(v))
    forms.add(encodeURIComponent(v).replace(/%20/g, "+"))
    forms.add(JSON.stringify(v).slice(1, -1))
  }
  for (const v of values) {
    add(v)
    // `Bearer <token>`: the token alone may be echoed.
    for (const part of v.split(/\s+/)) if (part !== v && part.length >= 4 && !AUTH_SCHEMES.test(part)) add(part)
  }
  return [...forms].filter(Boolean).sort((a, b) => b.length - a.length)
}

/** A function that replaces every form of the given values in a text. Values of any length count; empty ones do not. */
export function createRedactor(values: string[]): (text: string) => string {
  const forms = secretForms(values)
  return (text) => {
    let out = text
    for (const f of forms) if (out.includes(f)) out = out.split(f).join(MARK)
    return out
  }
}

/** The same applied to every string (and key) inside a JSON-like value. Returns a copy. */
export function redactDeep<T>(value: T, redact: (text: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redact(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [redact(k), walk(x)]))
    return v
  }
  return walk(value) as T
}

interface RpcMessage {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
  method?: string
}

/** A JSON-RPC response (not a notification or a request) to request `id`. */
function isResponseTo(m: unknown, id: number): m is RpcMessage {
  if (!m || typeof m !== "object" || Array.isArray(m)) return false
  const r = m as RpcMessage
  return r.id === id && r.method === undefined && ("result" in r || "error" in r)
}

export interface SseEvent {
  event: string
  data: string
}

/**
 * Incremental Server-Sent Events parser. Feed it chunks as they arrive; it
 * returns each event once, when its frame is complete. Handles CR, LF and CRLF
 * (also split across chunks) and multi-byte characters split across chunks.
 */
export class SseParser {
  private readonly decoder = new TextDecoder()
  private buffer = ""
  private data: string[] = []
  private event = ""

  push(chunk: Uint8Array | string): SseEvent[] {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true })
    const events: SseEvent[] = []
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.buffer)
      if (!m) break
      // A CR at the very end may be the first half of a CRLF: wait for the next chunk.
      if (m[0] === "\r" && m.index + 1 === this.buffer.length) break
      const line = this.buffer.slice(0, m.index)
      this.buffer = this.buffer.slice(m.index + m[0].length)
      if (line === "") {
        if (this.data.length > 0) events.push({ event: this.event || "message", data: this.data.join("\n") })
        this.data = []
        this.event = ""
        continue
      }
      if (line.startsWith(":")) continue
      const colon = line.indexOf(":")
      const field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? "" : line.slice(colon + 1)
      if (value.startsWith(" ")) value = value.slice(1)
      if (field === "event") this.event = value
      else if (field === "data") this.data.push(value)
    }
    return events
  }
}

/** JSON payloads of the `message` events in a complete SSE text. */
export function parseSseMessages(text: string): RpcMessage[] {
  const out: RpcMessage[] = []
  for (const e of new SseParser().push(`${text}\n\n`)) {
    if (e.event !== "message") continue
    try {
      out.push(JSON.parse(e.data) as RpcMessage)
    } catch {
      // not JSON: ignore the event
    }
  }
  return out
}

export function createMcpClient(options: McpClientOptions): McpClient {
  const doFetch = options.fetch ?? fetch
  const requestedProtocol = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION
  const defaultTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let negotiated: string | undefined
  let nextId = 0
  let sessionId: string | undefined
  let ready: Promise<void> | undefined
  let reiniting: Promise<void> | undefined

  const secrets: string[] = [...Object.values(options.headers ?? {}), ...(options.redact ?? [])]
  try {
    const u = new URL(options.endpoint)
    if (u.username) secrets.push(decodeURIComponent(u.username))
    if (u.password) secrets.push(decodeURIComponent(u.password))
    for (const v of u.searchParams.values()) secrets.push(v)
  } catch {
    // an invalid endpoint fails at the first request
  }
  const scrub = createRedactor(secrets)

  const protocol = () => negotiated ?? requestedProtocol

  /** An error whose text and data can carry remote content: scrubbed. */
  function remoteError(kind: McpErrorKind, message: string, extra: { code?: number; status?: number; data?: unknown } = {}): McpError {
    return new McpError(kind, scrub(message), { ...extra, ...(extra.data === undefined ? {} : { data: redactDeep(extra.data, scrub) }) })
  }

  function rpcError(method: string, e: NonNullable<RpcMessage["error"]>, status?: number): McpError {
    return remoteError("rpc", `${method}: ${e.message ?? "JSON-RPC error"} (${e.code ?? "no code"})`, { code: e.code, status, data: e.data })
  }

  interface Sent {
    reply?: RpcMessage
    headers: Headers
    /** Session id the request carried. */
    usedSession: string | undefined
  }

  /** One POST. `withSession: false` is for `initialize`: a stale session id must not go with it. */
  async function send(body: Record<string, unknown>, call: McpCallOptions, withSession: boolean): Promise<Sent> {
    const timeoutMs = call.timeoutMs ?? defaultTimeout
    const timeout = AbortSignal.timeout(timeoutMs)
    const signals = [timeout, call.detached ? undefined : options.signal, call.signal].filter((s): s is AbortSignal => s !== undefined)
    const signal = AbortSignal.any(signals)
    const method = String(body.method ?? "request")
    const id = body.id as number | undefined
    const usedSession = withSession ? sessionId : undefined
    try {
      const res = await doFetch(options.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": protocol(),
          ...(usedSession ? { "mcp-session-id": usedSession } : {}),
          ...options.headers,
        },
        body: JSON.stringify(body),
        signal,
      })
      if (id === undefined) {
        await res.arrayBuffer().catch(() => undefined)
        if (!res.ok) throw remoteError("http", `${method}: HTTP ${res.status}`, { status: res.status })
        return { headers: res.headers, usedSession }
      }
      const type = res.headers.get("content-type") ?? ""
      let reply: RpcMessage | undefined
      if (res.ok && type.includes("text/event-stream") && res.body) {
        reply = await readReply(res.body, id)
      } else {
        const text = await res.text()
        const found = jsonMessages(text, type).find((m) => isResponseTo(m, id))
        if (!res.ok) {
          // A JSON-RPC error body is more useful than the status line.
          const rpc = jsonMessages(text, type).find((m) => m.error)
          if (rpc?.error) throw rpcError(method, rpc.error, res.status)
          throw remoteError("http", `${method}: HTTP ${res.status}`, { status: res.status })
        }
        reply = found
      }
      if (!reply) throw remoteError("protocol", `${method}: the reply carries no response to request ${id}`, { status: res.status })
      if (reply.error) throw rpcError(method, reply.error, res.status)
      return { reply, headers: res.headers, usedSession }
    } catch (e) {
      if (e instanceof McpError) throw e
      if (timeout.aborted) throw new McpError("timeout", `${method}: no reply within ${timeoutMs} ms`, { origin: e })
      if (signal.aborted) throw new McpError("aborted", `${method}: aborted`, { origin: e })
      throw new McpError("network", scrub(`${method}: ${e instanceof Error ? e.message : String(e)}`))
    }
  }

  function jsonMessages(text: string, contentType: string): RpcMessage[] {
    if (contentType.includes("text/event-stream")) return parseSseMessages(text)
    try {
      const v = JSON.parse(text) as RpcMessage | RpcMessage[]
      return Array.isArray(v) ? v : [v]
    } catch {
      // Some servers label an SSE body as JSON.
      return parseSseMessages(text)
    }
  }

  /** Read an SSE body until the response to `id` is complete, then drop the rest of the stream. */
  async function readReply(stream: ReadableStream<Uint8Array>, id: number): Promise<RpcMessage | undefined> {
    const reader = stream.getReader()
    const parser = new SseParser()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (value) {
          for (const e of parser.push(value)) {
            if (e.event !== "message") continue
            let msg: unknown
            try {
              msg = JSON.parse(e.data)
            } catch {
              continue
            }
            if (isResponseTo(msg, id)) return msg
          }
        }
        if (done) {
          // A CR held back as the possible start of a CRLF ends the last line when the stream ends.
          for (const e of parser.push("\n")) {
            if (e.event !== "message") continue
            try {
              const msg: unknown = JSON.parse(e.data)
              if (isResponseTo(msg, id)) return msg
            } catch {
              // not JSON: ignore the event
            }
          }
          return undefined
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
  }

  async function handshake(call: McpCallOptions): Promise<void> {
    const init = await send(
      {
        jsonrpc: "2.0",
        id: ++nextId,
        method: "initialize",
        params: { protocolVersion: requestedProtocol, capabilities: {}, clientInfo: options.clientInfo ?? { name: "agentproto-collect", version: "0.0.0" } },
      },
      call,
      false,
    )
    // Bound only now that the handshake succeeded.
    const answer = (init.reply?.result as { protocolVersion?: unknown } | undefined)?.protocolVersion
    negotiated = typeof answer === "string" && answer ? answer : undefined
    sessionId = init.headers.get("mcp-session-id") || undefined
    try {
      await send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }, call, true)
    } catch (e) {
      sessionId = undefined
      negotiated = undefined
      throw e
    }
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

  /** One re-initialisation, however many calls met the 404 at once. */
  function reinitialise(call: McpCallOptions): Promise<void> {
    if (!reiniting) {
      sessionId = undefined
      negotiated = undefined
      ready = undefined
      reiniting = initialize(call).finally(() => {
        reiniting = undefined
      })
    }
    return reiniting
  }

  async function request(method: string, params: unknown, call: McpCallOptions): Promise<unknown> {
    await initialize(call)
    const used = sessionId
    const attempt = () => send({ jsonrpc: "2.0", id: ++nextId, method, params }, call, true)
    try {
      return (await attempt()).reply?.result
    } catch (e) {
      // 404 on a live session: the server forgot it. Start over once, however many calls met it.
      if (e instanceof McpError && e.kind === "http" && e.status === 404 && used) {
        await (sessionId === used && !reiniting ? reinitialise(call) : (reiniting ?? initialize(call)))
        return (await attempt()).reply?.result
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
      return redactDeep(tools, scrub)
    },
    async callTool(name, args = {}, call = {}) {
      const result = await request("tools/call", { name, arguments: args }, call)
      if (!result || typeof result !== "object") throw new McpError("protocol", `tools/call ${scrub(name)}: empty result`)
      return redactDeep(result as McpToolResult, scrub)
    },
    async close() {
      if (!sessionId) return
      const sid = sessionId
      sessionId = undefined
      ready = undefined
      try {
        await doFetch(options.endpoint, {
          method: "DELETE",
          headers: { "mcp-session-id": sid, "mcp-protocol-version": protocol(), ...options.headers },
          signal: AbortSignal.timeout(5000),
        })
      } catch {
        // best effort
      }
    },
    get sessionId() {
      return sessionId
    },
    get protocolVersion() {
      return protocol()
    },
    scrub,
  }
}
