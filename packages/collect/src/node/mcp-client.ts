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
 * - Remote text is scrubbed of the configured header values before it leaves
 *   the client, field by field: text content, structured string values, error
 *   messages, error data and causes. Protocol control fields (`isError`,
 *   `type`, the shape of the result) are never touched. A text that carries a
 *   value in a wrapped form (percent-encoded in either case, `\uXXXX` or
 *   other JSON escapes, double-encoded), or split across result blocks, is
 *   dropped whole and replaced by a fixed notice: it cannot be classified safely.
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
  /**
   * `callTool` only. Default true: the result's remote text is scrubbed as it
   * comes. A caller that unwraps or decodes the payload itself (a proxy wrapper,
   * a JSON text) passes false, decodes first, and then scrubs only the payload
   * fields with `scrubResult` or `scrubValue`.
   */
  scrub?: boolean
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
  /** Scrub a tool result's payload fields (never `isError`, `type` or the shape). */
  scrubResult(result: McpToolResult): McpToolResult
  /** Scrub the string values of decoded data (keys are kept unless `keys` is true). */
  scrubValue<T>(value: T, keys?: boolean): T
}

export const DEFAULT_PROTOCOL_VERSION = "2025-06-18"
const DEFAULT_TIMEOUT_MS = 30_000
const MARK = "[redacted]"
/** Words that name an authorization scheme, not a secret: they stay readable in messages. */
const AUTH_SCHEMES = /^(bearer|basic|digest|token|negotiate|apikey|api-key)$/i

/** Shown in place of a remote text that carried a credential in a form that cannot be cut out safely. */
export const REDACTED_NOTICE = "[redacted: the remote text carried a credential]"

function percentDecode(text: string): string {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
}

function unescapeJson(text: string): string {
  return text
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\(["\\/bfnrt])/g, (_m, c: string) => ({ b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" })[c] ?? c)
}

/** The text and what it says once its wrappers are removed (escapes, percent-encoding, form `+`), up to three layers deep. */
function decodedViews(text: string): string[] {
  const views = [text]
  let cur = text
  for (let i = 0; i < 3; i++) {
    const next = percentDecode(unescapeJson(cur))
    if (next === cur) break
    views.push(next)
    cur = next
  }
  for (const v of [...views]) if (v.includes("+")) views.push(v.replace(/\+/g, " "))
  return views
}

export interface Scrubber {
  /** Text with every raw occurrence replaced; whole text replaced by the notice when a wrapped form remains. */
  text(text: string): string
  /** Text blocks scrubbed one by one, then as their concatenation: a value split across blocks drops them all. */
  blocks(texts: string[]): string[]
  /** Every string value (and key, when `keys`) of a JSON-like value; the structure is untouched. Returns a copy. */
  values<T>(value: T, keys?: boolean): T
  /** A tool descriptor: its name and the keywords and property names of its schema are protocol and stay; its human text is scrubbed. */
  tool<T extends { name: string }>(tool: T): T
  /** Does the text carry a value, in any supported form. */
  carries(text: string): boolean
}

/** Values of any length count; empty ones do not. */
export function createScrubber(values: string[]): Scrubber {
  const raws = new Set<string>()
  for (const v of values) {
    if (!v) continue
    raws.add(v)
    // `Bearer <token>`: the token alone may be echoed.
    for (const part of v.split(/\s+/)) if (part !== v && part.length >= 4 && !AUTH_SCHEMES.test(part)) raws.add(part)
  }
  const sorted = [...raws].sort((a, b) => b.length - a.length)
  const carries = (text: string) => decodedViews(text).some((view) => sorted.some((r) => view.includes(r)))
  const text = (t: string): string => {
    if (sorted.length === 0) return t
    let out = t
    for (const r of sorted) if (out.includes(r)) out = out.split(r).join(MARK)
    // A wrapped form is still in what remains: it cannot be cut out safely.
    return carries(out) ? REDACTED_NOTICE : out
  }
  const blocks = (texts: string[]): string[] => {
    const each = texts.map(text)
    if (sorted.length === 0 || texts.length < 2) return each
    // Redacted block by block first. What a value still shows in the scrubbed concatenation crosses a block boundary:
    // only the blocks such a span touches are replaced.
    const joined = each.join("")
    const bounds: Array<[number, number]> = []
    let offset = 0
    for (const t of each) {
      bounds.push([offset, offset + t.length])
      offset += t.length
    }
    const touched = new Set<number>()
    for (const r of sorted) {
      for (let from = 0; ; ) {
        const at = joined.indexOf(r, from)
        if (at < 0) break
        const end = at + r.length
        bounds.forEach(([a, b], i) => {
          if (b > a && a < end && b > at) touched.add(i)
        })
        from = end
      }
    }
    // A wrapped form spread over blocks cannot be placed: the blocks that carry text all go.
    if (touched.size === 0 && carries(joined)) bounds.forEach(([a, b], i) => b > a && touched.add(i))
    return each.map((t, i) => (touched.has(i) ? REDACTED_NOTICE : t))
  }
  const walk = (v: unknown, keys: boolean): unknown => {
    if (typeof v === "string") return text(v)
    if (Array.isArray(v)) return v.map((x) => walk(x, keys))
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [keys ? text(k) : k, walk(x, keys)]))
    return v
  }
  /** Only the human text of a schema (`description`, `title` values) is remote data; keywords and property names are protocol. */
  const schema = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(schema)
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, (k === "description" || k === "title") && typeof x === "string" ? text(x) : schema(x)]))
    }
    return v
  }
  const tool = <T extends { name: string }>(t: T): T => {
    const o = t as Record<string, unknown>
    const out: Record<string, unknown> = { ...o }
    if (typeof o.title === "string") out.title = text(o.title)
    if (typeof o.description === "string") out.description = text(o.description)
    if (o.inputSchema !== undefined) out.inputSchema = schema(o.inputSchema)
    if (o.outputSchema !== undefined) out.outputSchema = schema(o.outputSchema)
    return out as T
  }
  return { text, blocks, values: <T>(v: T, keys = true) => walk(v, keys) as T, tool, carries }
}

/** Kept for callers that only need text scrubbing. */
export function createRedactor(values: string[]): (text: string) => string {
  return createScrubber(values).text
}

/** Block fields that are protocol control, not remote data. */
const CONTROL_FIELDS = new Set(["type", "mimeType"])

/**
 * Scrub a tool result: every string of every content block except its control
 * fields (`type`, `mimeType`), the text blocks together (a value split across
 * them is caught), and the whole `structuredContent` (keys too). `isError` and
 * the shape of the result are never touched.
 */
function scrubResult(result: McpToolResult, scrubber: Scrubber): McpToolResult {
  const out: McpToolResult = { ...result }
  if (Array.isArray(result.content)) {
    const blocks = result.content.map((b) =>
      b && typeof b === "object"
        ? (Object.fromEntries(Object.entries(b).map(([k, v]) => [k, CONTROL_FIELDS.has(k) || (k === "text" && b.type === "text") ? v : scrubber.values(v)])) as McpContentBlock)
        : b,
    )
    const textIdx = blocks.map((b, i) => (b && b.type === "text" && typeof b.text === "string" ? i : -1)).filter((i) => i >= 0)
    const scrubbed = scrubber.blocks(textIdx.map((i) => blocks[i]!.text as string))
    textIdx.forEach((i, n) => {
      blocks[i]!.text = scrubbed[n]!
    })
    out.content = blocks
  }
  if (result.structuredContent !== undefined) out.structuredContent = scrubber.values(result.structuredContent)
  return out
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
 * returns each event once, when its frame is complete. A bare CR, a bare LF and
 * CRLF each end a line (a CRLF cut between two chunks too), and multi-byte
 * characters split across chunks are decoded whole.
 */
export class SseParser {
  private readonly decoder = new TextDecoder()
  private line = ""
  private skipLf = false
  private data: string[] = []
  private event = ""

  push(chunk: Uint8Array | string): SseEvent[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true })
    const events: SseEvent[] = []
    for (const ch of text) {
      // A CR ends its line at once; one LF right after it belongs to the same line end.
      if (this.skipLf) {
        this.skipLf = false
        if (ch === "\n") continue
      }
      if (ch !== "\r" && ch !== "\n") {
        this.line += ch
        continue
      }
      this.skipLf = ch === "\r"
      const line = this.line
      this.line = ""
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
  /** Bumped each time an initialize is bound: a request knows which session it used. */
  let generation = 0

  const secrets: string[] = [...Object.values(options.headers ?? {}), ...(options.redact ?? [])]
  try {
    const u = new URL(options.endpoint)
    if (u.username) secrets.push(decodeURIComponent(u.username))
    if (u.password) secrets.push(decodeURIComponent(u.password))
    for (const v of u.searchParams.values()) secrets.push(v)
  } catch {
    // an invalid endpoint fails at the first request
  }
  const scrubber = createScrubber(secrets)
  const scrub = scrubber.text

  const protocol = () => negotiated ?? requestedProtocol

  const REDIRECTS = new Set([301, 302, 303, 307, 308])

  /**
   * One request. A redirect is never followed by the platform: it is followed
   * here, only to the same origin (credentials are resent only there), for every
   * method. A redirect to another origin is refused with a typed error, and
   * nothing is sent to it.
   */
  async function fetchSameOrigin(url: string, init: RequestInit): Promise<Response> {
    let target = url
    for (let hop = 0; hop < 6; hop++) {
      const res = await doFetch(target, { ...init, redirect: "manual" })
      const location = REDIRECTS.has(res.status) ? res.headers.get("location") : null
      if (!location) return res
      void res.body?.cancel().catch(() => undefined)
      let next: URL
      try {
        next = new URL(location, target)
      } catch {
        throw remoteError("http", `HTTP ${res.status}: redirect with an invalid location; refused`, { status: res.status })
      }
      if (next.origin !== new URL(target).origin) {
        // The location is not repeated: it can carry credentials.
        throw remoteError("http", `HTTP ${res.status}: redirect to another origin; refused, nothing was sent there`, { status: res.status })
      }
      target = next.toString()
    }
    throw remoteError("http", "too many redirects; refused")
  }

  /** An error whose text and data can carry remote content: scrubbed. */
  function remoteError(kind: McpErrorKind, message: string, extra: { code?: number; status?: number; data?: unknown } = {}): McpError {
    return new McpError(kind, scrub(message), { ...extra, ...(extra.data === undefined ? {} : { data: scrubber.values(extra.data) }) })
  }

  function scrubbedCause(e: unknown): Error {
    const copy = new Error(scrub(e instanceof Error ? e.message : String(e)))
    copy.name = e instanceof Error ? e.name : "Error"
    return copy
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
      const res = await fetchSameOrigin(options.endpoint, {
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
      // The underlying error can carry remote text (an abort reason, a socket message): keep a scrubbed copy as the cause.
      const origin = scrubbedCause(e)
      if (timeout.aborted) throw new McpError("timeout", `${method}: no reply within ${timeoutMs} ms`, { origin })
      if (signal.aborted) throw new McpError("aborted", `${method}: aborted`, { origin })
      throw new McpError("network", scrub(`${method}: ${e instanceof Error ? e.message : String(e)}`), { origin })
    }
  }

  /** The JSON-RPC messages of a body, if it has any. Decoding is optional and defensive: a null body or a null member is simply not a message. */
  function jsonMessages(text: string, contentType: string): RpcMessage[] {
    const onlyObjects = (list: unknown[]): RpcMessage[] => list.filter((m): m is RpcMessage => !!m && typeof m === "object" && !Array.isArray(m))
    if (contentType.includes("text/event-stream")) return onlyObjects(parseSseMessages(text))
    try {
      const v: unknown = JSON.parse(text)
      return onlyObjects(Array.isArray(v) ? v : [v])
    } catch {
      // Some servers label an SSE body as JSON.
      return onlyObjects(parseSseMessages(text))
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
      // Not awaited: cancelling one branch of a teed body waits for the other, which may never be read.
      void reader.cancel().catch(() => undefined)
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
    // The result must say which protocol it speaks; nothing is bound to a reply that does not.
    const result = init.reply?.result as { protocolVersion?: unknown } | undefined
    if (!result || typeof result !== "object" || Array.isArray(result) || typeof result.protocolVersion !== "string" || !result.protocolVersion) {
      throw new McpError("protocol", "initialize: the result carries no protocolVersion")
    }
    // Bound only now that the handshake succeeded.
    const sid = init.headers.get("mcp-session-id") || undefined
    negotiated = result.protocolVersion
    sessionId = sid
    generation++
    try {
      await send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }, call, true)
    } catch (e) {
      invalidate()
      throw e
    }
  }

  /** Forget the session: the next call starts a new one. */
  function invalidate(): void {
    sessionId = undefined
    negotiated = undefined
    ready = undefined
  }

  /**
   * A handshake or recovery that someone else started. A detached (cleanup) call
   * waits for it only within its own deadline, and starts its own when the other
   * one failed (it was cancelled), so a cancelled run can still clean up.
   */
  async function shared(call: McpCallOptions, current: () => Promise<void> | undefined, start: () => Promise<void>): Promise<void> {
    const other = current()
    if (!other) return start()
    if (!call.detached) return other
    const limit = call.timeoutMs ?? defaultTimeout
    let waited = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        waited = true
        reject(new McpError("timeout", `waiting for the session: no result within ${limit} ms`))
      }, limit)
    })
    try {
      await Promise.race([other, deadline])
    } catch (e) {
      if (waited) throw e
      // The other one failed (cancelled): take over.
      return shared(call, current, start)
    } finally {
      clearTimeout(timer)
    }
  }

  function initialize(call: McpCallOptions = {}): Promise<void> {
    return shared(
      call,
      () => ready,
      () => {
        ready = handshake(call).catch((e) => {
          ready = undefined
          throw e
        })
        return ready
      },
    )
  }

  /** One re-initialisation, however many calls met the 404 at once. */
  function reinitialise(call: McpCallOptions): Promise<void> {
    return shared(
      call,
      () => reiniting,
      () => {
        invalidate()
        reiniting = initialize(call).finally(() => {
          reiniting = undefined
        })
        return reiniting
      },
    )
  }

  async function request(method: string, params: unknown, call: McpCallOptions): Promise<unknown> {
    await initialize(call)
    const usedSession = sessionId
    const usedGeneration = generation
    const attempt = () => send({ jsonrpc: "2.0", id: ++nextId, method, params }, call, true)
    try {
      return (await attempt()).reply?.result
    } catch (e) {
      // HTTP 404 on a request that carried a session: the server forgot it, whatever the body says.
      // Start over once, however many calls met it; a call that used an older generation just retries.
      if (e instanceof McpError && e.status === 404 && usedSession) {
        await (generation === usedGeneration || reiniting ? reinitialise(call) : initialize(call))
        const replayGeneration = generation
        try {
          return (await attempt()).reply?.result
        } catch (again) {
          // A session that fails its replay is never kept.
          if (generation === replayGeneration) invalidate()
          throw again
        }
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
      return tools.map((t) => scrubber.tool(t))
    },
    async callTool(name, args = {}, call = {}) {
      const result = await request("tools/call", { name, arguments: args }, call)
      if (!result || typeof result !== "object") throw new McpError("protocol", `tools/call ${scrub(name)}: empty result`)
      return call.scrub === false ? (result as McpToolResult) : scrubResult(result as McpToolResult, scrubber)
    },
    async close() {
      if (!sessionId) return
      const sid = sessionId
      sessionId = undefined
      ready = undefined
      try {
        await fetchSameOrigin(options.endpoint, {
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
    scrubResult: (r) => scrubResult(r, scrubber),
    scrubValue: (v, keys = false) => scrubber.values(v, keys),
  }
}
