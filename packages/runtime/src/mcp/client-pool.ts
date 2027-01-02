/**
 * mcp-client-pool — the daemon as an MCP *client* to any resolved server
 * config, not just an `imported-mcps.json` entry.
 *
 * `McpProxyRegistry` (mcp/proxy.ts) keys its clients on import ids; the MCP
 * Apps host (mcp/apps-host.ts) instead resolves a harness's server alias
 * per session (session config → project → user → imports), and two sessions
 * in different projects may resolve the same alias to different servers.
 * So this pool keys clients on a stable hash of the resolved connection
 * config: sessions that resolve to the same config share one connection.
 *
 * Both paths open transports through `openMcpClient` below, so stdio / http
 * / sse behave the same whichever registry asked.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js"
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js"
import type {
  CallToolResult,
  ReadResourceResult,
  Tool,
} from "@modelcontextprotocol/sdk/types.js"
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js"
import {
  getToolUiResourceUri,
  isToolVisibilityAppOnly,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/app-bridge"
import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server"
import type { DiscoveredMcp } from "./discovery.js"
import type { ImportedMcpEntry } from "./imports.js"
import { createDaemonOAuthProvider, wrapOAuthFetch, type McpOAuthConfig, type McpOAuthSecretIO } from "./oauth.js"
import { describeMcpFailure } from "./auth-required.js"
import { isDriveShareEndpoint, DRIVE_SHARE_TOOL } from "./modern/drive-share.js"
import { readResourceRefusingQuestions } from "./read-resource.js"
import { registerChildPid, unregisterChildPid } from "@agentproto/harness"
import { createContentKeyedSchemaValidator } from "./schema-validator-cache.js"
import { DAEMON_PID_ENV } from "../operator-proof/client.js"
import { SESSION_ID_ENV } from "../sessions/env.js"
import { programEnvOf, type ProgramEnv } from "./program-env.js"
import { agentprotoHome } from "../agentproto-home.js"

/** The connection-relevant slice of a server config — what a transport
 *  needs, nothing about where it was found. `DiscoveredMcp` (and so an
 *  import's `snapshot`) is structurally one. */
export interface McpConnectionConfig {
  type: DiscoveredMcp["type"]
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  /** http/sse only: authenticate with the OAuth state stored for this import. */
  oauth?: McpOAuthConfig
}

const callHeaders = new AsyncLocalStorage<Record<string, string>>()

/** Run `fn` with `headers` added to every request a forwarding connection sends inside it. */
export function withCallHeaders<T>(headers: Record<string, string> | undefined, fn: () => T): T {
  return headers === undefined ? fn() : callHeaders.run(headers, fn)
}

/** The per-call headers of the call in flight, if any. */
export function currentCallHeaders(): Record<string, string> | undefined {
  return callHeaders.getStore()
}

/**
 * A `fetch` that adds the in-flight call's headers (the caller session and
 * node, `caller-scope.ts`) to each request, replacing any header of the same
 * name the connection config carries so a configured value cannot forge them.
 */
export function callerForwardingFetch(base: typeof fetch = fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const extra = callHeaders.getStore()
    if (extra === undefined) return base(input, init)
    const headers = new Headers(init?.headers)
    for (const [name, value] of Object.entries(extra)) headers.set(name, value)
    return base(input, { ...init, headers })
  }) as typeof fetch
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])

/**
 * Whether a connection receives the caller headers: an http/sse server on this
 * machine, or one that opted in (`forwardCaller` on its import entry). A
 * third-party server is never told which node a session runs in by default.
 */
export function shouldForwardCallerHeaders(config: McpConnectionConfig, optIn = false): boolean {
  if (config.type !== "http" && config.type !== "sse") return false
  if (optIn) return true
  if (!config.url) return false
  try {
    return LOOPBACK_HOSTS.has(new URL(config.url).hostname)
  } catch {
    return false
  }
}

const warnedInherited = new Set<string>()

/** Names the variables `env` refers to, with no default, that the daemon does not have. */
function unsetReferences(env: Record<string, string>): string[] {
  const names = Object.values(env).flatMap(value =>
    [...value.matchAll(ENV_PLACEHOLDER)].flatMap(([, name, fallback]) =>
      fallback === undefined && process.env[name!] === undefined ? [name!] : [],
    ),
  )
  return [...new Set(names)].sort()
}

/** Once per import and process: names only, never values. */
function warnInherited(label: string, env: Record<string, string>): void {
  if (warnedInherited.has(label)) return
  warnedInherited.add(label)
  const unset = unsetReferences(env)
  console.warn(
    `[mcp] ${label} gets the daemon's whole environment. ` +
      `Its configuration declares: ${Object.keys(env).sort().join(", ") || "no variable"}.` +
      (unset.length > 0 ? ` Referenced and not set for the daemon: ${unset.join(", ")}.` : ""),
  )
}

export interface OpenMcpClientOptions {
  /** Prefix for config errors, e.g. `import "chrome-devtools"`. */
  label: string
  /** Advertised client capabilities. Default `{}`. */
  capabilities?: ClientCapabilities
  /** Expand `${VAR}` / `${VAR:-default}` in http/sse header values, the
   *  way claude-code expands them in `.mcp.json`. Env values are always
   *  expanded. Default false. */
  expandHeaders?: boolean
  /** http/sse + `config.oauth` only: explicit secret IO, preferred over the
   *  `getMcpCredentialDeps()` ambient fallback (see `createDaemonOAuthProvider`
   *  for why the fallback is bundling-topology-dependent and should not be
   *  relied on by a caller in a different tsup entry than the daemon). */
  oauthSecrets?: McpOAuthSecretIO
  /** stdio: which environment the program gets. Default: what `config` is marked with, else `declared`. */
  programEnv?: ProgramEnv
  /** http/sse only: send the in-flight call's caller headers (see `withCallHeaders`). Default false. */
  forwardCallHeaders?: boolean
}

/**
 * Replace `${VAR}` and `${VAR:-default}` placeholders in env values
 * with the corresponding `process.env` entry (or default), the same
 * way claude-code / cursor expand mcp-server env. When the variable
 * is unset and no default is given, the placeholder is dropped — the
 * upstream then sees the env var as absent rather than as the
 * literal `${MISSING_VAR}`, which it usually treats as "use default
 * config" rather than "explicit empty token".
 */
const ENV_PLACEHOLDER = /\$\{([A-Z_][A-Z0-9_]*)(?::-([^}]*))?\}/gi

/** Would {@link expandEnvPlaceholders} replace part of this value? */
export const hasEnvPlaceholder = (value: string): boolean => value.search(ENV_PLACEHOLDER) >= 0

export function expandEnvPlaceholders(
  raw: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const expanded = v.replace(
      ENV_PLACEHOLDER,
      (_match, name: string, fallback: string | undefined) => {
        const fromEnv = process.env[name]
        if (fromEnv !== undefined) return fromEnv
        if (fallback !== undefined) return fallback
        return ""
      }
    )
    // Drop the var entirely if it expanded to empty — keeps the
    // upstream from receiving an empty-string token + treating it as
    // a real (but invalid) credential.
    if (expanded.length === 0) continue
    out[k] = expanded
  }
  return out
}

export async function safeClose(client: Client | null): Promise<void> {
  if (!client) return
  try {
    await client.close()
  } catch {
    // best-effort
  }
}

/** Beside the SDK's default set (`PATH`, `HOME`, …): temporary files and the locale. */
const EXTRA_PROGRAM_ENV = ["TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE"] as const

function basicProgramEnv(): Record<string, string> {
  const extra = EXTRA_PROGRAM_ENV.flatMap(key => {
    const value = process.env[key]
    return value === undefined ? [] : [[key, value]]
  })
  return { ...getDefaultEnvironment(), ...Object.fromEntries(extra) }
}

/** This process's marker and session id, when it has them: a server's own env never replaces them. */
function ownIdentityEnv(): Record<string, string> {
  return Object.fromEntries(
    [DAEMON_PID_ENV, SESSION_ID_ENV].flatMap(key => {
      const value = process.env[key]
      return value ? [[key, value]] : []
    }),
  )
}

const PROXY_ENV = /^(https?|all|no)_proxy$/i

/**
 * For a program that failed to start: the daemon variables it was not given and may need, by name only.
 * Those its own output mentions, and the proxy settings, which a program can use without saying so.
 */
function withheldEnvHint(given: Record<string, string>, output: string): string {
  const mentioned = new Set(output.match(/[A-Za-z_][A-Za-z0-9_]*/g))
  const names = Object.keys(process.env)
    .filter(name => !(name in given) && (PROXY_ENV.test(name) || (/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(name) && mentioned.has(name))))
    .sort()
  const rule = "The program gets a basic environment and the variables its entry declares only"
  return names.length === 0
    ? `${rule}.`
    : `${rule}. Set here and not passed to it: ${names.join(", ")}. Declare in its env the ones it needs.`
}

/** What the daemon checks before it starts or reaches a server (`launch-guard.ts`). A process without one (the CLI) checks nothing. */
export interface LaunchGuard {
  /** Before a stdio command is spawned: throws unless the daemon may start it. */
  admitStart(config: McpConnectionConfig, label: string): Promise<void>
  /** Before an import is written: throws unless the caller may set this command. */
  admitImport(entry: ImportedMcpEntry): Promise<void>
  /** The fetch of an imported http/sse server. */
  guardFetch(base: FetchLike): FetchLike
}

/** The guards of the gateways of this process, the last installed one active: removing one never takes another's. */
const launchGuards: LaunchGuard[] = []
/** Configs that are a session's own mount (`app-resolve.ts`). */
const ownMounts = new WeakSet<McpConnectionConfig>()

/** Returns what removes this guard again. */
export function installLaunchGuard(guard: LaunchGuard): () => void {
  launchGuards.push(guard)
  return () => {
    const at = launchGuards.indexOf(guard)
    if (at !== -1) launchGuards.splice(at, 1)
  }
}

export function installedLaunchGuard(): LaunchGuard | undefined {
  return launchGuards.at(-1)
}

/** A session's own mount: what the session was given to connect with, so it is not guarded as a server the daemon reaches for it. */
export function markOwnMount(config: McpConnectionConfig): void {
  ownMounts.add(config)
}

/** Configs whose server receives a call's headers (`callTool`'s `headers`). */
const headerMounts = new WeakSet<McpConnectionConfig>()

export function markForwardsCallHeaders(config: McpConnectionConfig): void {
  headerMounts.add(config)
}

/** A JSON-RPC 2.0 message (or batch) as sent by the SSE transport's POST. */
function isJsonRpcMessage(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0 && value.every(isJsonRpcMessage)
  if (!value || typeof value !== "object") return false
  const message = value as Record<string, unknown>
  return (
    message.jsonrpc === "2.0" &&
    (typeof message.method === "string" || "result" in message || "error" in message)
  )
}

function isJsonRpcPost(init: RequestInit | undefined): boolean {
  if ((init?.method ?? "GET").toUpperCase() !== "POST") return false
  const body = init?.body
  if (typeof body !== "string") return false
  try {
    return isJsonRpcMessage(JSON.parse(body))
  } catch {
    return false
  }
}

function isOAuthTokenGrantPost(init: RequestInit | undefined): boolean {
  if ((init?.method ?? "GET").toUpperCase() !== "POST") return false
  const body = init?.body
  if (typeof body === "string") return /(?:^|&)grant_type=/.test(body)
  if (body instanceof URLSearchParams) return body.has("grant_type")
  return false
}

/**
 * Capture a 403 from the MCP endpoint before the SDK sees it. The SDK's
 * `StreamableHTTPError` only keeps the status and text, and with an OAuth
 * provider the SDK treats a 403 `insufficient_scope` as a cue to `auth()`
 * (refreshing/saving tokens). Throwing here instead keeps the response headers
 * on the error so callers can name the missing scope, and leaves credentials
 * untouched: a 403 is a refused action on a kept connection, never a sign-in.
 *
 * For SSE the initial GET goes to the configured URL, but MCP messages are
 * POSTed to the endpoint announced on the stream (same origin, separate path).
 * Match those JSON-RPC POSTs too, while leaving OAuth token grants to
 * `wrapOAuthFetch`.
 */
function forbiddenResponseFetch(base: FetchLike, endpointUrl: string): FetchLike {
  const endpoint = new URL(endpointUrl)
  return async (input, init) => {
    const res = await base(input, init)
    if (res.status !== 403) return res
    if (isOAuthTokenGrantPost(init)) return res
    const requested = typeof input === "string" ? input : input.href
    let requestedUrl: URL
    try {
      requestedUrl = new URL(requested, endpoint)
    } catch {
      return res
    }
    const isEndpoint = requestedUrl.href === endpoint.href
    const isSseMessagePost = requestedUrl.origin === endpoint.origin && isJsonRpcPost(init)
    if (!isEndpoint && !isSseMessagePost) return res
    const text = await res.text().catch(() => "")
    const method = (init?.method ?? "GET").toUpperCase()
    const detail =
      method === "POST"
        ? `Error POSTing to endpoint: ${text}`
        : `Failed to open SSE stream: ${res.statusText || res.status}`
    const error = new StreamableHTTPError(res.status, detail)
    const wwwAuthenticate = res.headers.get("www-authenticate")
    Object.assign(error, {
      headers: res.headers,
      ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
    })
    throw error
  }
}

export async function openMcpClient(
  config: McpConnectionConfig,
  opts: OpenMcpClientOptions
): Promise<Client> {
  const client = new Client(
    { name: "agentproto-daemon-proxy", version: "0.1.0" },
    {
      capabilities: opts.capabilities ?? {},
      // The pool and the proxy keep this client for the daemon's lifetime and
      // re-list its tools on a TTL: the SDK's default validator would compile
      // and keep every re-listed outputSchema again (schema-validator-cache.ts).
      jsonSchemaValidator: createContentKeyedSchemaValidator(),
    }
  )
  if (config.type === "stdio") {
    if (!config.command) {
      throw new Error(`${opts.label} is stdio but has no command field`)
    }
    // claude-code / cursor / vscode all support `${VAR}` placeholders
    // in the env map (and the more permissive `${VAR:-default}`
    // form). Our scanner stores the snapshot verbatim — expand at
    // spawn time so live env changes work without a re-import, and
    // tokens like REPLICATE_API_TOKEN don't end up forwarded as the
    // literal string `${REPLICATE_API_TOKEN}`.
    await installedLaunchGuard()?.admitStart(config, opts.label)
    const expandedEnv = expandEnvPlaceholders(config.env ?? {})
    const mode = opts.programEnv ?? programEnvOf(config) ?? "declared"
    const declaredOnly = mode === "declared"
    if (declaredOnly) {
      const unset = unsetReferences(config.env ?? {})
      if (unset.length > 0) {
        throw new Error(`${opts.label} is not started: its env refers to variables not set for the daemon: ${unset.join(", ")}`)
      }
    } else {
      warnInherited(opts.label, config.env ?? {})
    }
    if (declaredOnly && config.env?.AGENTPROTO_HOME !== undefined) {
      console.warn(`[mcp] ${opts.label} declares AGENTPROTO_HOME: ignored, the program gets the daemon's home.`)
    }
    const programEnv = {
      ...(declaredOnly ? basicProgramEnv() : (process.env as Record<string, string>)),
      ...expandedEnv,
      ...ownIdentityEnv(),
      // Set last and always: the daemon's home is not something an entry chooses.
      ...(declaredOnly ? { AGENTPROTO_HOME: agentprotoHome() } : {}),
    }
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args ?? [],
      cwd: config.cwd,
      env: programEnv,
      // Pipe stderr so we can include it in the error message instead of
      // surfacing the opaque "Connection closed" MCP error code.
      stderr: "pipe",
    })
    const stderrBuf: string[] = []
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBuf.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
      if (stderrBuf.length > 40) stderrBuf.shift()
    })
    try {
      await client.connect(transport)
    } catch (err) {
      const stderrText = stderrBuf.join("").trim()
      const msg = err instanceof Error ? err.message : String(err)
      const hint = declaredOnly ? `\n${withheldEnvHint(programEnv, `${msg}\n${stderrText}`)}` : ""
      throw new Error(`${msg}${stderrText ? `\nstderr: ${stderrText.slice(-600)}` : ""}${hint}`)
    }
    // Track the spawned server process so a daemon crash takes it down too
    // (see `child-registry.ts`); drop it on close so a reused pid is never
    // signalled.
    const pid = transport.pid
    registerChildPid(pid)
    const previousOnClose = client.onclose
    client.onclose = () => {
      unregisterChildPid(pid)
      previousOnClose?.()
    }
    return client
  }
  const headers = opts.expandHeaders
    ? expandEnvPlaceholders(config.headers ?? {})
    : (config.headers ?? {})
  const forward = opts.forwardCallHeaders || headerMounts.has(config) ? callerForwardingFetch() : undefined
  const guarded = ownMounts.has(config) ? undefined : installedLaunchGuard()?.guardFetch(forward ?? fetch)
  const ownFetch = guarded ?? forward
  const oauthFailure = config.oauth ? { current: undefined as Error | undefined } : undefined
  const authFetch = config.oauth
    ? wrapOAuthFetch(ownFetch ?? fetch, config.oauth.alias, oauthFailure)
    : (ownFetch ?? fetch)
  if (config.type === "http") {
    if (!config.url) throw new Error(`${opts.label} has no url`)
    const transport = new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { headers },
      fetch: forbiddenResponseFetch(authFetch, config.url),
      ...(config.oauth
        ? { authProvider: createDaemonOAuthProvider(config.oauth, config.url, opts.oauthSecrets, oauthFailure) }
        : {}),
    })
    await client.connect(transport)
    return client
  }
  if (config.type === "sse") {
    if (!config.url) throw new Error(`${opts.label} has no url`)
    const transport = new SSEClientTransport(new URL(config.url), {
      requestInit: { headers },
      fetch: forbiddenResponseFetch(authFetch, config.url),
      ...(config.oauth
        ? { authProvider: createDaemonOAuthProvider(config.oauth, config.url, opts.oauthSecrets, oauthFailure) }
        : {}),
    })
    await client.connect(transport)
    return client
  }
  throw new Error(
    `${opts.label} has unsupported transport type "${config.type}"`
  )
}

/** Stable identity of a connection config: sha256 over a key-sorted JSON
 *  rendering, so `{a,b}` and `{b,a}` (or a re-read of the same file) hash
 *  alike. Undefined fields are dropped by JSON itself. */
export function mcpConfigKey(config: McpConnectionConfig): string {
  return createHash("sha256").update(canonicalJson(config)).digest("hex")
}

/** The one key-sorted rendering of a value the daemon hashes (`mcpConfigKey`, `serverIdentity`). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`
  }
  return JSON.stringify(value)
}

/** One UI-bearing tool of a server, per the MCP Apps spec. */
export interface McpUiToolEntry {
  name: string
  /** `ui://…`, from ext-apps `getToolUiResourceUri(tool)`. */
  resourceUri: string
  /** ext-apps `isToolVisibilityAppOnly(tool)`. */
  appOnly: boolean
}

/** Per-client UI index, built from the cached `tools/list`. */
export interface McpUiToolIndex {
  tools: McpUiToolEntry[]
  /** Every app-only tool, UI or not. */
  appOnlyTools: string[]
  /** Every tool name the server declared in `tools/list`, UI or not. */
  allToolNames: string[]
  /** Tools whose `_meta.ui.visibility` is an array that omits `"app"` — per
   *  the MCP Apps spec (ext-apps `_meta.ui.visibility`), the default
   *  `["model", "app"]` applies whenever the array is absent, so only an
   *  explicit array without `"app"` lands here. */
  notAppVisibleTools: string[]
}

/** ext-apps only exports `isToolVisibilityAppOnly` / `isToolVisibilityModelOnly`
 *  (each true only for the exact single-element array); the gate needs the
 *  general spec rule instead — visible to the app unless `visibility` is an
 *  array that omits `"app"`. */
function isToolAppVisible(tool: Tool): boolean {
  const meta = tool._meta
  const ui = isRecord(meta?.ui) ? meta.ui : undefined
  const visibility = ui?.visibility
  if (!Array.isArray(visibility)) return true
  return visibility.includes("app")
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

export function buildUiToolIndex(tools: readonly Tool[]): McpUiToolIndex {
  const ui: McpUiToolEntry[] = []
  const appOnlyTools: string[] = []
  const allToolNames: string[] = []
  const notAppVisibleTools: string[] = []
  for (const tool of tools) {
    allToolNames.push(tool.name)
    const appOnly = isToolVisibilityAppOnly(tool)
    if (appOnly) appOnlyTools.push(tool.name)
    if (!isToolAppVisible(tool)) notAppVisibleTools.push(tool.name)
    const resourceUri = getToolUiResourceUri(tool)
    if (resourceUri) ui.push({ name: tool.name, resourceUri, appOnly })
  }
  return { tools: ui, appOnlyTools, allToolNames, notAppVisibleTools }
}

/** The capability a host advertises so servers that gate their UI tools on
 *  client support (ext-apps `getUiCapability`) expose them to us. */
export const MCP_APPS_CLIENT_CAPABILITIES: ClientCapabilities = {
  extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } },
}

/** Opens a client for a config — injectable so tests can count connects. */
export type McpClientOpener = (
  config: McpConnectionConfig,
  label: string
) => Promise<Client>

const defaultOpener: McpClientOpener = (config, label) =>
  openMcpClient(config, {
    label,
    capabilities: MCP_APPS_CLIENT_CAPABILITIES,
    expandHeaders: true,
  })

/** Message shapes that mean the connection itself died (or was never
 *  attached), or that the upstream rejected our credentials (401/403: a
 *  rotated token) — the same set `McpProxyRegistry.callTool` treats as
 *  "reconnect next time".
 *
 *  `Not connected` is the MCP SDK's exact message when a request is issued
 *  after its transport went away (`Protocol.request`: `if (!this._transport)`).
 *  It does not contain "closed"/"disconnect", so a dead stdio client used to
 *  keep its handle forever and every later call failed with that same message.
 *  The other entries are the neighbouring stream/socket failure shapes. */
export const DEAD_CONNECTION_RE =
  /closed|disconnect|EPIPE|ECONNRESET|ECONNREFUSED|ERR_STREAM_DESTROYED|socket hang up|\bnot connected\b|\b40[13]\b|unauthorized|forbidden|oauth login required|expired or revoked/i

/** How long a network (`http`/`sse`) `tools/list` stays fresh. A stateless
 *  streamable-HTTP server keeps no session, so a restart is never observed as
 *  a disconnect; without a TTL its cached list would live forever. */
export const DEFAULT_TOOL_CACHE_TTL_MS = 45_000

/** Upstream replies that mean the named tool is gone (or never existed),
 *  the trigger to re-list. Covers both a thrown JSON-RPC error and the
 *  `isError: true` tool result the SDK server returns for an unknown tool. */
const UNKNOWN_TOOL_RE =
  /unknown tool|tool\s+["'`]?[\w.:-]+["'`]?\s+not found|no such tool/i

export function isUnknownToolError(message: string): boolean {
  return UNKNOWN_TOOL_RE.test(message)
}

/** Whether a `tools/call` result is the SDK's unknown-tool error shape. */
export function resultIsUnknownTool(result: unknown): boolean {
  if (!result || typeof result !== "object") return false
  const r = result as { isError?: unknown; content?: unknown }
  if (r.isError !== true || !Array.isArray(r.content)) return false
  const text = r.content
    .map(part => {
      if (!part || typeof part !== "object") return ""
      const block = part as { type?: unknown; text?: unknown }
      return block.type === "text" && typeof block.text === "string" ? block.text : ""
    })
    .join(" ")
  return isUnknownToolError(text)
}

/** `tools/list` is a paginated MCP result (`nextCursor`); a server with
 *  enough tools may spread them over several pages. The UI index needs
 *  every tool the server has — a first-page-only read would make page-2+
 *  tools read as nonexistent to `mcp/apps-host.ts`'s app-UI `callTool`
 *  gate. Capped so a server whose cursor never terminates can't hang a
 *  connect forever. */
const MAX_TOOL_LIST_PAGES = 50

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
    const result = await client.listTools(cursor !== undefined ? { cursor } : undefined)
    tools.push(...result.tools)
    if (!result.nextCursor) break
    cursor = result.nextCursor
  }
  return tools
}

export interface PooledMcpClientOptions {
  /** Network transports only: how long a cached `tools/list` stays fresh. */
  toolCacheTtlMs?: number
  /** Clock seam for tests. */
  now?: () => number
}

/**
 * A lazily-connected client for one config. Caches `tools/list` and the UI
 * index derived from it; both are dropped whenever the connection is, when
 * the server sends `notifications/tools/list_changed`, when a network cache
 * outlives its TTL, or when a call names a tool the cache does not know.
 */
export class PooledMcpClient {
  private client: Client | null = null
  private connecting: Promise<Client> | null = null
  private tools: Tool[] | null = null
  private index: McpUiToolIndex | null = null
  private toolsFetchedAt = 0
  private refreshing: Promise<void> | null = null
  private lastRefreshError: unknown = null
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(
    readonly key: string,
    readonly config: McpConnectionConfig,
    private readonly label: string,
    private readonly opener: McpClientOpener,
    options: PooledMcpClientOptions = {}
  ) {
    this.ttlMs = options.toolCacheTtlMs ?? DEFAULT_TOOL_CACHE_TTL_MS
    this.now = options.now ?? Date.now
  }

  private get isNetwork(): boolean {
    return this.config.type === "http" || this.config.type === "sse"
  }

  /** Connect (once; concurrent callers share the attempt) and list tools.
   *  Throws the connect/list error — callers classify it. */
  private async connected(): Promise<Client> {
    if (this.client) return this.client
    if (!this.connecting) {
      this.connecting = (async () => {
        const client = await this.opener(this.config, this.label)
        // A transport that closes on its own (stdio process killed, socket
        // gone) never reaches a call that could classify the failure: drop
        // the cached client/list as soon as the SDK reports the close, so the
        // next read reconnects instead of serving a dead handle. Preserve the
        // opener's handler (stdio pid unregistration).
        const previousOnClose = client.onclose
        let closed = false
        client.onclose = () => {
          closed = true
          previousOnClose?.()
          if (this.client === client) this.forgetClient(client)
        }
        try {
          const tools = await listAllTools(client)
          if (closed) throw new Error("Not connected")
          this.client = client
          this.tools = tools
          this.index = null
          this.toolsFetchedAt = this.now()
          this.lastRefreshError = null
          // Register after the first list so a notification racing the
          // connect cannot be overwritten by that list's result.
          client.setNotificationHandler?.(ToolListChangedNotificationSchema, () => {
            this.invalidateTools()
          })
          return client
        } catch (err) {
          if (this.client === client) this.forgetClient(client)
          await safeClose(client)
          throw err
        }
      })().finally(() => {
        this.connecting = null
      })
    }
    return this.connecting
  }

  /** Re-list `tools/list`, coalescing concurrent callers into one request.
   *  A failed refresh keeps the existing cache unless the connection died. */
  async refreshTools(): Promise<void> {
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      const client = this.client
      if (!client) return
      try {
        const tools = await listAllTools(client)
        // The connection may have been reset/replaced while the list was in
        // flight; never let the old client's result overwrite the new cache.
        if (this.client !== client) return
        this.tools = tools
        this.index = null
        this.toolsFetchedAt = this.now()
        this.lastRefreshError = null
      } catch (err) {
        this.lastRefreshError = err
        await this.dropIfDead(err, client)
      }
    })().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  async listTools(options?: { refresh?: boolean }): Promise<Tool[]> {
    await this.connected()
    if (options?.refresh || this.tools === null || this.toolsStale()) {
      await this.refreshTools()
    }
    if (this.tools === null) {
      // A refresh that could not produce a list must not masquerade as an
      // empty server: surface the failure, as the pre-cache path did.
      throw this.lastRefreshError instanceof Error
        ? this.lastRefreshError
        : new Error(`tools/list failed for ${this.label}`)
    }
    return this.tools
  }

  async uiIndex(): Promise<McpUiToolIndex> {
    const tools = await this.listTools()
    this.index ??= buildUiToolIndex(tools)
    return this.index
  }

  async readResource(uri: string): Promise<ReadResourceResult> {
    const client = await this.connected()
    try {
      return await readResourceRefusingQuestions(client, uri)
    } catch (err) {
      await this.dropIfDead(err, client)
      throw err
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    headers?: Record<string, string>
  ): Promise<CallToolResult> {
    if (name === DRIVE_SHARE_TOOL && isDriveShareEndpoint(this.config.url)) {
      throw new Error("share_file on the official Google Drive import is not available on this path; nothing was sent.")
    }
    const client = await this.connected()
    // A name the cache does not know is exactly the case a restarted server
    // adds tools in: re-list before forwarding, so the call is not sent
    // against a list we already know is incomplete.
    if (this.tools !== null && !this.tools.some(t => t.name === name)) {
      await this.refreshTools()
    }
    try {
      const result = await withCallHeaders(headers, () => client.callTool({ name, arguments: args }))
      // The SDK's return type also admits the legacy `{ toolResult }`
      // shape (protocol 2024-10-07); normalise it into content.
      const normalised: CallToolResult =
        "content" in result && Array.isArray(result.content)
          ? (result as CallToolResult)
          : {
              content: [{ type: "text", text: JSON.stringify(result.toolResult ?? null) }],
            }
      // The SDK reports an unknown tool as an `isError` result, not a throw.
      if (resultIsUnknownTool(normalised)) this.invalidateTools()
      return normalised
    } catch (err) {
      const failure = describeMcpFailure(err)
      if (failure.verdict === "other" && isUnknownToolError(failure.message)) {
        this.invalidateTools()
      } else {
        await this.dropIfDead(err, client)
      }
      throw err
    }
  }

  /** Forget the connection (and with it the tool list + index). */
  async reset(): Promise<void> {
    const client = this.client
    this.forgetClient(client)
    await safeClose(client)
  }

  private invalidateTools(): void {
    this.tools = null
    this.index = null
    this.toolsFetchedAt = 0
    this.lastRefreshError = null
  }

  /** Drop `client` only if it is still the live one, so a late error or
   *  close from an old connection never discards a newer one. */
  private forgetClient(client: Client | null): void {
    if (client === null || this.client !== client) return
    this.client = null
    this.invalidateTools()
  }

  private toolsStale(): boolean {
    if (!this.isNetwork || this.tools === null) return false
    return this.now() - this.toolsFetchedAt > this.ttlMs
  }

  private async dropIfDead(err: unknown, client: Client): Promise<void> {
    const failure = describeMcpFailure(err)
    // Decide from the structured HTTP status first. A known 403 is a refused
    // action on a live connection, not a dead one; an untyped error keeps the
    // historical message-shape reconnection (including `forbidden`/`HTTP 403`).
    const dead =
      failure.status !== undefined
        ? failure.verdict === "auth_required"
        : failure.verdict === "auth_required" || DEAD_CONNECTION_RE.test(failure.message)
    if (dead && this.client === client) await this.reset()
  }
}

export class McpClientPool {
  private clients = new Map<string, PooledMcpClient>()

  constructor(
    private readonly opener: McpClientOpener = defaultOpener,
    private readonly options: PooledMcpClientOptions = {}
  ) {}

  /** The pooled client for `config`, created on first use. `label` only
   *  names the server in config errors. */
  get(config: McpConnectionConfig, label: string): PooledMcpClient {
    // A connection opened for a session's own mount is never shared with another server of the same shape.
    const key = `${mcpConfigKey(config)}${programEnvOf(config) === "inherited" ? ":inherited" : ""}${ownMounts.has(config) ? ":own" : ""}${headerMounts.has(config) ? ":headers" : ""}`
    let pooled = this.clients.get(key)
    if (!pooled) {
      pooled = new PooledMcpClient(key, config, label, this.opener, this.options)
      this.clients.set(key, pooled)
    }
    return pooled
  }

  get size(): number {
    return this.clients.size
  }

  async closeAll(): Promise<void> {
    await Promise.all(Array.from(this.clients.values()).map(c => c.reset()))
    this.clients.clear()
  }
}
