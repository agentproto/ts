/**
 * `@agentproto/app-client` — framework-free typed client for the
 * `window.McpApp` bridge an agentproto host injects into an app's UI.
 *
 * An app's UI is a static bundle that can run in three places, and this
 * module's whole job is making `connectMcpApp()` behave identically in all
 * three without the app author branching on where it's running:
 *
 *   1. "host" — embedded in an MCP-Apps panel, or served by
 *      `agentproto app serve` (which injects a `window.McpApp` bridge script
 *      whose `callTool` proxies to the daemon's `/mcp` endpoint — see
 *      `packages/cli/src/app-serve.ts`'s `buildBridgeScript`). `window.McpApp`
 *      exists, so we use it directly.
 *
 *   2. "bridge" — `agentproto app dev`'s plain `vite dev` server, which has
 *      no injected `window.McpApp` but does proxy a same-origin
 *      `POST /__agentproto/tool-call` route to the daemon. We construct the
 *      connection optimistically in this mode (no upfront network probe —
 *      the frozen contract forbids one) and only find out whether the route
 *      is really there on the first `callTool`.
 *
 *   3. "standalone" — a bare `vite dev`/`vite preview`/`file://` open with
 *      no bridge at all (e.g. a UI developer iterating without the daemon
 *      running). The first `callTool`'s network failure/404/non-JSON
 *      response flips the connection permanently to standalone and replays
 *      that call against caller-supplied mock handlers — the graceful floor
 *      so a UI never hard-fails just because nothing is listening.
 *
 * `connectMcpApp()` never throws for a *missing* host — standalone is always
 * reachable. It can still reject if a *present* `window.McpApp`'s `connect()`
 * itself rejects (a broken host is a real error, not something to paper
 * over).
 */

/** The object the daemon/panel injects as `window.McpApp`. */
export interface McpAppGlobal {
  connect(): Promise<McpAppBridge>
}

export interface McpAppBridge {
  callTool(name: string, args?: Record<string, unknown>): Promise<unknown>
  /** A tool of ANOTHER app, declared in this app's `ui.crossApp`. Only the
   *  daemon's own `/apps/:appId/ui` page has it; any other host leaves it
   *  absent or rejects. The daemon decides, never the page. */
  callAppTool?(appId: string, name: string, args?: Record<string, unknown>): Promise<unknown>
  updateModelContext(ctx: Record<string, unknown>): Promise<unknown>
  openLink(url: string): Promise<unknown>
  onTeardown(cb: () => void): void
  /** JSON-RPC `ui/message`. `_meta` is forwarded as-is. Optional: a bridge
   *  without it makes `sendMessage` reject with an `McpMessageError`. */
  sendMessage?(params: {
    content: Array<{ type: "text"; text: string }>
    _meta?: Record<string, unknown>
  }): Promise<unknown>
  /** Host capabilities from the `ui/initialize` result. */
  getHostCapabilities?(): unknown
}

export type McpConnectionMode = "host" | "bridge" | "standalone"

/** Result envelope of an MCP tools/call — the wire shape callTool unwraps. */
export interface McpToolResultEnvelope {
  isError?: boolean
  structuredContent?: Record<string, unknown>
  content?: ReadonlyArray<{ type: string; text?: string }>
}

import {
  buildMessageParams,
  DEFAULT_MAX_MESSAGE_LENGTH,
  hostCanDraft,
  McpMessageError,
  type MessageMode,
  type SendMessageOptions,
} from "./message.js"

/**
 * Whether a failed HTTP call is worth retrying: a server error (>= 500),
 * 401 (credentials may refresh), 408 (timeout) or 429 (rate limit). Other
 * statuses mean the request itself is wrong, so repeating it cannot help.
 */
export function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 401 || status === 408 || status === 429
}

/**
 * The error a tool call raises, the same shape for every client. On the wire
 * a tool error is `{ "error": { "code": string, "message": string } }`, in
 * the JSON text of an `isError: true` result or in an HTTP error body, with an
 * optional `retryable: true`. Daemon tools also send flat forms (`{error,
 * message}`, `{error, code}`, `{error, errorCode}`), read the same way.
 *
 * This is the app-client's own class, not `@agentproto/tool`'s `ToolError`:
 * that package brings `ajv`, `zod` and the manifest loaders, too heavy for a
 * dependency-free browser client. The shape is compatible (`name`, string
 * `code`, `retryable`), so its `isToolError` also accepts this one.
 */
export class ToolError extends Error {
  /** The tool's `error.code` (e.g. `clip_not_played`), else `"tool_error"`. */
  readonly code: string
  /** Whether repeating the same call may succeed: the payload's
   *  `error.retryable` when it is `true`, or, for an HTTP failure, whether
   *  {@link isRetryableStatus} accepts the status. Otherwise `false`: the
   *  daemon answered, so repeating the call will not help. */
  readonly retryable: boolean
  /** HTTP status of a failed REST/bridge call; `undefined` for an `isError`
   *  result. */
  readonly status?: number

  constructor(code: string, message: string, retryable = false, status?: number) {
    super(message)
    this.name = "ToolError"
    this.code = code
    this.retryable = retryable
    this.status = status
  }
}

/** A failed `callTool`: a {@link ToolError} (so one `instanceof ToolError`
 *  catches both entry points) that keeps the tool name, mode and raw detail.
 *  `code` and `retryable` come from a JSON detail (see {@link ToolError}), else
 *  `"tool_error"` and `false`; a bridge HTTP failure also sets `status`. */
export class McpToolError extends ToolError {
  readonly toolName: string
  readonly mode: McpConnectionMode
  /** Concatenated text content of the error result, if any. */
  readonly detail?: string

  constructor(toolName: string, mode: McpConnectionMode, detail?: string, status?: number, payload?: string) {
    // `payload` is the raw error body when `detail` is only its message, so
    // the code and retryable of the body are not lost.
    const parsed = parseErrorText(payload ?? detail)
    super(
      parsed.code,
      `MCP tool "${toolName}" failed in ${mode} mode${detail ? `: ${detail}` : ""}`,
      parsed.retryable || (status !== undefined && isRetryableStatus(status)),
      status,
    )
    this.name = "McpToolError"
    this.toolName = toolName
    this.mode = mode
    this.detail = detail
  }
}

/** The daemon's over-budget marker (`MCP_RESULT_MAX_BYTES`,
 *  `packages/mcp-server/src/to-mcp-tool.ts` `capResult`): the whole result
 *  was dropped, so it must never be read as an empty payload. */
export interface McpTruncatedMarker {
  truncated: true
  totalBytes: number
  hint: string
}

/** A tool result the daemon replaced with its {@link McpTruncatedMarker}.
 *  Subclass of {@link McpToolError}, so existing `catch` blocks still see a
 *  failed call; paging callers test `instanceof` to retry with a smaller
 *  page. */
export class McpResultTruncatedError extends McpToolError {
  readonly totalBytes: number
  readonly hint: string

  constructor(toolName: string, mode: McpConnectionMode, marker: McpTruncatedMarker) {
    super(
      toolName,
      mode,
      `result truncated by the daemon's MCP result cap (${marker.totalBytes} bytes)${marker.hint ? `; ${marker.hint}` : ""}`,
    )
    this.name = "McpResultTruncatedError"
    this.totalBytes = marker.totalBytes
    this.hint = marker.hint
  }
}

/** The {@link McpTruncatedMarker} in `value` (a parsed body or a raw text),
 *  else `undefined`. Matches the error form current daemons send and the
 *  successful form older daemons sent. */
export function parseTruncatedMarker(value: unknown): McpTruncatedMarker | undefined {
  let v = value
  if (typeof v === "string") {
    try {
      v = JSON.parse(v)
    } catch {
      return undefined
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const o = v as Record<string, unknown>
  if (o.truncated !== true || typeof o.totalBytes !== "number") return undefined
  return { truncated: true, totalBytes: o.totalBytes, hint: typeof o.hint === "string" ? o.hint : "" }
}

export type StandaloneToolHandler = (
  args: Record<string, unknown>,
) => Promise<unknown> | unknown

export interface ConnectOptions {
  /** Same-origin POST route probed when window.McpApp is absent.
   *  Default "/__agentproto/tool-call" (matches `app serve` and the
   *  `app dev` proxy). */
  bridgeRoute?: string
  /** Mock tool handlers for standalone mode (plain `vite dev`, file://).
   *  A called tool with no handler rejects with McpToolError. */
  standaloneTools?: Readonly<Record<string, StandaloneToolHandler>>
  /** Longest message `sendMessage` accepts, in UTF-16 code units (JS
   *  `string.length`; an emoji counts 2). Positive integer, else the
   *  default of 8000 applies. */
  maxMessageLength?: number
}

export interface McpConnection {
  readonly mode: McpConnectionMode
  /** Typed unwrap of an MCP call: envelope.isError → reject McpToolError;
   *  structuredContent → returned (it wins over `content`); else first text
   *  content JSON.parse'd when parseable, else the raw text. When that parsed
   *  value is itself a text envelope (the daemon's app tool route wraps a
   *  daemon tool's result a second time) it is opened the same way, down to
   *  the data, and an inner `isError` rejects too; no content → undefined-ish record.
   *  Caller supplies the expected shape via the type parameter and a
   *  runtime narrowing is NOT performed (documented). */
  callTool<TResult>(name: string, args?: Record<string, unknown>): Promise<TResult>
  /** Call `name` of ANOTHER app (`appId`), a tool this app declares in
   *  `ui.crossApp`. Same unwrap as {@link callTool}. Rejects with
   *  {@link McpToolError} when the host has no cross-app call or the daemon
   *  refuses it (not declared, not exposed, a `write` tool the target does not
   *  list in its own `ui.tools`, an `approve` tool); it never falls back to an
   *  unchecked call. */
  callAppTool<TResult>(appId: string, name: string, args?: Record<string, unknown>): Promise<TResult>
  updateModelContext(ctx: Record<string, unknown>): Promise<void>
  openLink(url: string): Promise<void>
  /** Post `text` as a user message (`ui/message`). Resolves with the mode
   *  really used: `"draft"` (text in the composer, not sent) or `"send"`.
   *  `preferDraft` only drafts when {@link canDraftMessage}; otherwise the
   *  host sends. Rejects with {@link McpMessageError} for empty or over-limit
   *  text, or when there is no host to receive it. Call from a user gesture
   *  (a click): hosts may refuse otherwise. */
  sendMessage(text: string, options?: SendMessageOptions): Promise<MessageMode>
  /** Whether the host advertises composer drafts (`openai/message.draft`). */
  canDraftMessage(): boolean
  onTeardown(cb: () => void): void
  /** Fires once if the connection downgrades bridge → standalone. */
  onModeChange(cb: (mode: McpConnectionMode) => void): void
}

declare global {
  interface Window {
    McpApp?: McpAppGlobal
  }
}

const DEFAULT_BRIDGE_ROUTE = "/__agentproto/tool-call"

/**
 * Unwrap a raw MCP `tools/call` result (shape: {@link McpToolResultEnvelope})
 * per the frozen rule: `isError` rejects, `structuredContent` wins over
 * `content`, a single text content block is JSON-parsed when possible (and
 * opened again while the parsed value is itself a text envelope), and
 * an empty/missing content list resolves to `{}`. The generic cast at the
 * end is intentional and documented on `McpConnection.callTool` — the caller
 * asserts the shape, this function does not verify it at runtime.
 */
function unwrapEnvelope<TResult>(
  raw: unknown,
  toolName: string,
  mode: McpConnectionMode,
): TResult {
  const envelope = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>

  if (envelope.isError === true) {
    const detail = extractTextDetail(envelope)
    const marker = parseTruncatedMarker(detail)
    if (marker) throw new McpResultTruncatedError(toolName, mode, marker)
    throw new McpToolError(toolName, mode, detail)
  }

  const structuredContent = envelope.structuredContent
  if (typeof structuredContent === "object" && structuredContent !== null) {
    return structuredContent as TResult
  }

  const content = envelope.content
  if (Array.isArray(content) && content.length > 0) {
    const first = content[0] as Record<string, unknown> | undefined
    const text = first?.text
    if (typeof text === "string") {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return text as unknown as TResult
      }
      // An older daemon sent the marker as a SUCCESS; it is still a lost
      // payload, never data.
      const marker = parseTruncatedMarker(parsed)
      if (marker) throw new McpResultTruncatedError(toolName, mode, marker)
      // The daemon's app tool route wraps a daemon tool's own MCP result a
      // second time (`textResult(result)`), so the text of a page's answer is
      // itself an envelope: open it too. Only a text block counts as an
      // envelope, so data that merely has a `content` field is left alone.
      if (isTextEnvelope(parsed)) return unwrapEnvelope<TResult>(parsed, toolName, mode)
      return parsed as TResult
    }
  }

  return {} as TResult
}

/** An MCP tool result: `content` is a list whose first block is a text block. */
function isTextEnvelope(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  const content = (value as Record<string, unknown>).content
  if (!Array.isArray(content) || content.length === 0) return false
  const first = content[0] as Record<string, unknown> | undefined
  return typeof first === "object" && first !== null && first.type === "text" && typeof first.text === "string"
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** First content block that carries text (a block without `type` counts). */
function firstTextBlock(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (isRecord(block) && (block.type === undefined || block.type === "text") && typeof block.text === "string") {
      return block.text
    }
  }
  return undefined
}

interface ParsedErrorText {
  code: string
  message: string
  retryable: boolean
}

const nonEmptyString = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)

/** Code, message and retryable of a failed result's text. For a JSON object:
 *  the nested `{error:{code,message,retryable}}`, or the flat forms the daemon
 *  tools send: `{error, message}` (`error` is the code), `{error, code}` and
 *  `{error, errorCode}` (`error` is the message), `{message}`. The code falls
 *  back to `"tool_error"` and a nested message to the code. A text that is not
 *  such an object is the message itself, else `"Tool call failed"`. */
function parseErrorText(text: string | undefined): ParsedErrorText {
  if (!text) return { code: "tool_error", message: "Tool call failed", retryable: false }
  try {
    const body: unknown = JSON.parse(text)
    if (isRecord(body)) {
      const { error } = body
      if (isRecord(error)) {
        const code = nonEmptyString(error.code) ?? "tool_error"
        return { code, message: nonEmptyString(error.message) ?? code, retryable: error.retryable === true }
      }
      const message = nonEmptyString(body.message)
      const flat = nonEmptyString(error)
      const code = nonEmptyString(body.code) ?? nonEmptyString(body.errorCode) ?? (message && flat) ?? "tool_error"
      const resolved = message ?? flat
      if (resolved) return { code, message: resolved, retryable: body.retryable === true }
    }
  } catch {
    // not JSON: the raw text is the message
  }
  return { code: "tool_error", message: text, retryable: false }
}

/**
 * Turn an MCP `tools/call` result into the tool's value.
 *
 * 1. A value that is not an object (or is an array) is returned unchanged.
 * 2. `isError: true` throws a {@link ToolError} (`retryable` from the
 *    payload, no `status`), checked before anything else. Its `code` and message come
 *    from the first text block: `error.code` and `error.message` when that
 *    text is a JSON object (an `error` string or a `message` also give the
 *    message), else the text itself, else `"Tool call failed"`. The nested
 *    `error` is read only for an `isError` result: a successful result that
 *    carries `{error: ...}` is returned as data.
 * 3. A `structuredContent` object is returned as is; it wins over `content`.
 * 4. Otherwise the first text block (`type` `"text"` or absent) is
 *    `JSON.parse`d and the parsed value is unwrapped again, so an envelope
 *    wrapped twice, or a failed one wrapped inside a success, still resolves
 *    or throws. Text that is not JSON is returned as a string.
 * 5. An object with no text block (no `content`, `content: []`, only
 *    non-text blocks) is returned unchanged, never `undefined`.
 *
 * The daemon's over-cap marker ({@link McpTruncatedMarker}), sent either as
 * the text of an `isError` result or as a successful JSON text, throws
 * {@link McpResultTruncatedError} like `callTool`, never data. `context`
 * only names the tool and mode in that error's message; the defaults are
 * `"tools/call"` and `"standalone"` (no host involved).
 */
export function parseToolResult(
  result: unknown,
  context: { toolName?: string; mode?: McpConnectionMode } = {},
): unknown {
  if (!isRecord(result)) return result
  const text = firstTextBlock(result.content)
  const truncated = (marker: McpTruncatedMarker) =>
    new McpResultTruncatedError(context.toolName ?? "tools/call", context.mode ?? "standalone", marker)
  if (result.isError === true) {
    const marker = parseTruncatedMarker(text)
    if (marker) throw truncated(marker)
    {
      const { code, message, retryable } = parseErrorText(text)
      throw new ToolError(code, message, retryable)
    }
  }
  if (isRecord(result.structuredContent)) return result.structuredContent
  if (text === undefined) return result
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return text
  }
  const marker = parseTruncatedMarker(parsed)
  if (marker) throw truncated(marker)
  // Outside the try: an inner failed envelope must throw, not read as text.
  return parseToolResult(parsed, context)
}

/** Concatenate every text content block's `text`, for an error's `detail`. */
function extractTextDetail(envelope: Record<string, unknown>): string | undefined {
  const content = envelope.content
  if (!Array.isArray(content)) return undefined
  const texts = content
    .map((item) =>
      typeof item === "object" && item !== null
        ? (item as Record<string, unknown>).text
        : undefined,
    )
    .filter((text): text is string => typeof text === "string")
  return texts.length > 0 ? texts.join("\n") : undefined
}

/** Extract `.message` from an error body shaped like `app-serve`'s
 *  `callDaemonTool` failure responses (`{ error, message }`). */
function extractErrorMessage(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined
  const message = (body as Record<string, unknown>).message
  return typeof message === "string" ? message : undefined
}

async function standaloneCall<TResult>(
  standaloneTools: Readonly<Record<string, StandaloneToolHandler>>,
  name: string,
  args: Record<string, unknown> | undefined,
): Promise<TResult> {
  const handler = standaloneTools[name]
  if (!handler) {
    throw new McpToolError(name, "standalone", `no standalone handler registered for tool "${name}"`)
  }
  const result = await handler(args ?? {})
  return result as TResult
}

/** One id per call, minted before the send: a browser resend after a dropped connection carries the same one. */
function newRequestId(): string {
  let id = ""
  try {
    const bytes = new Uint8Array(16)
    globalThis.crypto.getRandomValues(bytes)
    id = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")
  } catch {
    // A page with no crypto still gets an id, unique enough for one caller's retries.
  }
  while (id.length < 32) id += Math.floor(Math.random() * 16).toString(16)
  return id
}

/** A resolved `fetch` to the bridge route: either a usable envelope, or a
 *  signal that the route isn't really there (triggers the standalone
 *  downgrade). A real HTTP error from an existing route (e.g. the daemon
 *  being unreachable) throws directly instead — that's not a missing
 *  bridge, it's a failed call. */
async function fetchBridgeEnvelope(
  bridgeRoute: string,
  name: string,
  args: Record<string, unknown> | undefined,
): Promise<{ downgrade: true } | { downgrade: false; envelope: unknown }> {
  let res: Response
  try {
    res = await fetch(bridgeRoute, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, args: args ?? {}, requestId: newRequestId() }),
    })
  } catch {
    return { downgrade: true }
  }
  if (res.status === 404) return { downgrade: true }

  let body: unknown
  try {
    body = await res.json()
  } catch {
    return { downgrade: true }
  }

  if (!res.ok) {
    throw new McpToolError(name, "bridge", extractErrorMessage(body) ?? `HTTP ${res.status}`, res.status, JSON.stringify(body))
  }
  return { downgrade: false, envelope: body }
}

/** `mode: "host"` connection — a thin pass-through to the injected/panel
 *  bridge. Host mode is terminal: it never downgrades. */
function createHostConnection(bridge: McpAppBridge, maxMessageLength: number): McpConnection {
  const canDraft = (): boolean => hostCanDraft(bridge.getHostCapabilities?.())
  return {
    mode: "host",
    async callTool<TResult>(name: string, args?: Record<string, unknown>): Promise<TResult> {
      const raw = await bridge.callTool(name, args ?? {})
      return unwrapEnvelope<TResult>(raw, name, "host")
    },
    async callAppTool<TResult>(appId: string, name: string, args?: Record<string, unknown>): Promise<TResult> {
      if (!bridge.callAppTool) throw new McpToolError(name, "host", "this host has no cross-app call")
      let raw: unknown
      try {
        raw = await bridge.callAppTool(appId, name, args ?? {})
      } catch (err) {
        // The bridge rejects with a plain Error on a refusal (HTTP 403 cross_app_refused).
        if (err instanceof McpToolError) throw err
        throw new McpToolError(name, "host", err instanceof Error ? err.message : String(err))
      }
      return unwrapEnvelope<TResult>(raw, name, "host")
    },
    async updateModelContext(ctx: Record<string, unknown>): Promise<void> {
      await bridge.updateModelContext(ctx)
    },
    async openLink(url: string): Promise<void> {
      await bridge.openLink(url)
    },
    canDraftMessage: canDraft,
    async sendMessage(text: string, options?: SendMessageOptions): Promise<MessageMode> {
      // No receiver beats any text validation: report that first.
      if (!bridge.sendMessage) {
        throw new McpMessageError(
          "unsupported",
          typeof text === "string" ? text.length : 0,
          maxMessageLength,
          "host bridge has no sendMessage",
        )
      }
      const draft = options?.preferDraft === true && canDraft()
      const params = buildMessageParams(text, draft, maxMessageLength)
      await bridge.sendMessage(params)
      return draft ? "draft" : "send"
    },
    onTeardown(cb: () => void): void {
      bridge.onTeardown(cb)
    },
    onModeChange(): void {
      // Host mode is terminal — nothing to notify about, ever.
    },
  }
}

/** `mode: "bridge"` connection that can downgrade to `"standalone"` on the
 *  first `callTool`. Once the first call resolves — either confirming the
 *  bridge route is real, or downgrading — that outcome is permanent. */
function createFallbackConnection(
  bridgeRoute: string,
  standaloneTools: Readonly<Record<string, StandaloneToolHandler>>,
  maxMessageLength: number,
): McpConnection {
  let mode: McpConnectionMode = "bridge"
  let bridgeConfirmed = false
  const modeChangeListeners: Array<(mode: McpConnectionMode) => void> = []

  function downgradeToStandalone(): void {
    if (mode === "standalone") return
    mode = "standalone"
    for (const cb of modeChangeListeners) cb("standalone")
  }

  async function callTool<TResult>(name: string, args?: Record<string, unknown>): Promise<TResult> {
    if (mode === "standalone") {
      return standaloneCall<TResult>(standaloneTools, name, args)
    }

    const outcome = await fetchBridgeEnvelope(bridgeRoute, name, args)
    if (outcome.downgrade) {
      if (!bridgeConfirmed) {
        downgradeToStandalone()
        return standaloneCall<TResult>(standaloneTools, name, args)
      }
      // A previously-confirmed bridge suddenly looking unreachable is a real
      // failure, not a fresh "there's no bridge at all" signal — don't
      // re-downgrade a connection that already proved itself.
      throw new McpToolError(name, "bridge", "bridge route became unavailable (404/non-JSON response)")
    }

    bridgeConfirmed = true
    return unwrapEnvelope<TResult>(outcome.envelope, name, "bridge")
  }

  return {
    get mode(): McpConnectionMode {
      return mode
    },
    callTool,
    async callAppTool<TResult>(_appId: string, name: string): Promise<TResult> {
      throw new McpToolError(name, mode, "cross-app calls need the daemon's own app page; none was used")
    },
    async updateModelContext(): Promise<void> {
      // No host to persist model context with in bridge/standalone modes —
      // the graceful floor is a no-op, not an error.
    },
    async openLink(url: string): Promise<void> {
      if (typeof window !== "undefined") window.open(url, "_blank")
    },
    canDraftMessage: () => false,
    async sendMessage(text: string): Promise<MessageMode> {
      throw new McpMessageError("unsupported", typeof text === "string" ? text.length : 0, maxMessageLength, "no host to receive a message")
    },
    onTeardown(cb: () => void): void {
      if (typeof window !== "undefined") window.addEventListener("beforeunload", cb)
    },
    onModeChange(cb: (mode: McpConnectionMode) => void): void {
      modeChangeListeners.push(cb)
    },
  }
}

/**
 * Resolve a `window.McpApp` bridge connection. Resolution order:
 * `window.McpApp` (host panel / `app serve` injection) → optimistic bridge
 * mode probed lazily on the first `callTool` (the `app dev` proxy) →
 * standalone. Never throws for a missing host — standalone is the graceful
 * floor. Can still reject if a *present* `window.McpApp.connect()` itself
 * rejects.
 */
export async function connectMcpApp(options: ConnectOptions = {}): Promise<McpConnection> {
  const bridgeRoute = options.bridgeRoute ?? DEFAULT_BRIDGE_ROUTE
  const standaloneTools = options.standaloneTools ?? {}
  const maxMessageLength =
    Number.isInteger(options.maxMessageLength) && (options.maxMessageLength as number) > 0
      ? (options.maxMessageLength as number)
      : DEFAULT_MAX_MESSAGE_LENGTH

  const host = typeof window !== "undefined" ? window.McpApp : undefined
  if (host) {
    const bridge = await host.connect()
    return createHostConnection(bridge, maxMessageLength)
  }
  return createFallbackConnection(bridgeRoute, standaloneTools, maxMessageLength)
}

export { pageAll, type PageAllOptions } from "./page-all.js"
export {
  DEFAULT_MAX_MESSAGE_LENGTH,
  hostCanDraft,
  McpMessageError,
  type MessageMode,
  type SendMessageOptions,
} from "./message.js"
