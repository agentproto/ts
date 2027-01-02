/**
 * mcp-proxy — connect the daemon as an MCP *client* to every server
 * the user imported via `~/.agentproto/imported-mcps.json`, and
 * surface their tools through dedicated MCP tools on the daemon's
 * own server. The chain looks like:
 *
 *   operator (cloud Acme)  ──MCP──▶  agentproto-daemon (this proxy)
 *                                       │
 *                                       ├──stdio──▶ chrome-devtools-mcp
 *                                       └──http───▶ goose-bridge
 *
 * v1 design choice: instead of re-registering each upstream tool
 * under a namespaced name (which requires JSON-Schema↔Zod conversion
 * for every exotic shape — recursive refs, oneOf, etc.), the proxy
 * exposes two indirection tools:
 *   - `mcp_list_imported_tools(alias?)` lets the operator discover
 *     what's available
 *   - `mcp_call_imported(alias, toolName, args)` invokes a specific
 *     tool, forwarding the JSON args verbatim
 *
 * Trade-off: agents do a 2-step (list → call) instead of seeing the
 * imports directly in their tool palette. We keep tool inputs
 * unconstrained at the MCP layer; validation is the upstream
 * server's job. v2 can re-expose namespaced tools once we ship a
 * solid JSON-Schema → Zod converter.
 *
 * Lifecycle: clients are connected lazily on the first call that
 * touches them and held open until daemon shutdown. The registry
 * notices new/removed imports by stat'ing the imports file's mtime
 * before each call — cheap, avoids forcing the HTTP routes to push.
 */

import { currentDetachContext, DETACHABLE_CALL_TIMEOUT_MS } from "../tool-jobs/detach-context.js"
import { promises as fs } from "node:fs"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { ErrorCode, McpError, NotificationSchema, ToolListChangedNotificationSchema, type ReadResourceResult } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { APP_EVENT_NOTIFICATION_METHOD } from "../apps/events.js"
import { flattenLeafTypeUnions } from "./tool-schema.js"
import {
  DEFAULT_TOOL_CACHE_TTL_MS,
  DEAD_CONNECTION_RE,
  isUnknownToolError,
  openMcpClient,
  resultIsUnknownTool,
  safeClose,
  shouldForwardCallerHeaders,
  withCallHeaders,
} from "./client-pool.js"
import {
  fromCredentialDeps,
  getFreshMcpOAuthAccessToken,
  isMcpOAuthUnavailableError,
  isMcpOAuthTokensRefusedError,
  mcpOAuthRef,
} from "./oauth.js"
import { getMcpCredentialDeps } from "./credential-deps.js"
import { liveSourcePaths, resolveImportConnection, sameDecidedServer } from "./import-resolve.js"
import { identityOf, importIdentity } from "./server-identity.js"
import {
  loadImportedMcps,
  secretRefKeys,
  IMPORTED_MCPS_PATH,
  type ImportedMcpEntry,
} from "./imports.js"
import { discoverMcps, type DiscoveredMcp } from "./discovery.js"
import {
  authRequiredHint,
  describeMcpFailure,
  looksLikeAuthFailure,
  type AuthRequiredHint,
  type McpFailure,
  type McpFailureVerdict,
} from "./auth-required.js"
import { matchesAnyToolPattern } from "../tools/tool-name-pattern.js"
export { describeMcpError } from "./auth-required.js"
import {
  localFileActionFor,
  prepareLocalFileAction,
  runLocalFileAction,
  type PreparedLocalFileAction,
} from "./local-file-transfer.js"
import { handleInputRequired, importedCallMeta, inputRequiredContinuations, type InputRequiredEngine } from "./input-required.js"
import type { DriveShareRelay } from "./input-required.js"
import { isOfficialDriveShareTarget, DRIVE_SHARE_ENDPOINT, DRIVE_SHARE_TOOL, type DriveShareBinding } from "./modern/drive-share.js"

interface ProxyClient {
  entry: ImportedMcpEntry
  /** Live MCP client. Null while a connect is in-flight or after a
   *  connection error — the next call retries. */
  client: Client | null
  /** In-flight connect + first list, so concurrent callers on a missing or
   *  just-dropped handle share one open instead of racing N processes. */
  connecting?: Promise<void> | null
  /** Tools list cached after the first successful fetch. Cleared on
   *  disconnect, a `tools/list_changed` notification, an expired HTTP TTL,
   *  an unknown-tool reply, or an explicit `invalidate`. */
  tools: ProxyToolDescriptor[] | null
  /** Names the upstream annotated `readOnlyHint: true`, from the last listing. */
  readOnlyTools?: Set<string>
  /** When `tools` was last listed (epoch ms). */
  toolsFetchedAt?: number
  /** In-flight re-list, so concurrent refreshes share one request. */
  refreshing?: Promise<void> | null
  /** Last connection error message, kept so listAliases can surface
   *  diagnostics to the operator without re-throwing on every list. */
  lastError: string | null
  /** How `lastError` is classified, so status/authRequired never re-reads its text. */
  lastErrorKind?: McpFailureVerdict
  /** mtime signature of the live source file(s) (`resolve: "live"` only);
   *  a change forces a reconnect so rotated/edited source config applies. */
  liveSig?: string
  /** Set by the last resolution attempt. */
  stale?: { reason: string }
  /** `server.identity` of the configuration this connection was opened from; undefined when it cannot be named. */
  identity?: string
  /** Name healed in memory when the source entry was renamed. */
  originName?: string
}

export interface ProxyToolDescriptor {
  name: string
  description?: string
  /** JSON Schema as published by the upstream server. Forwarded to
   *  the operator verbatim — they read it to figure out args. */
  inputSchema?: unknown
  /** Opaque metadata from the upstream tool listing. Carries client-side
   *  hints such as `x-client-resolve`. */
  _meta?: Record<string, unknown>
}

/** True for a remote import set to sign in with OAuth that holds no token yet
 *  (never connected, or its login was erased): no connection attempt is needed
 *  to know the person has to connect it. Unreadable store = unknown = false. */
async function lacksOAuthLogin(entry: ImportedMcpEntry): Promise<boolean> {
  if (entry.auth?.type !== "oauth" || !isRemote(entry) || !entry.snapshot.url) return false
  const read = getMcpCredentialDeps().resolveMcpSecret
  if (!read) return false
  try {
    const raw = await read(mcpOAuthRef(entry.id))
    if (!raw) return true
    const state = JSON.parse(raw) as { serverOrigin?: string; tokens?: { access_token?: string; refresh_token?: string } }
    if (state.serverOrigin !== new URL(entry.snapshot.url).origin) return true
    return !state.tokens?.access_token && !state.tokens?.refresh_token
  } catch {
    return false
  }
}

function isRemote(entry: Pick<ImportedMcpEntry, "snapshot">): boolean {
  return entry.snapshot.type === "http" || entry.snapshot.type === "sse"
}

export interface ProxyAliasSummary {
  alias: string
  importId: string
  source: DiscoveredMcp["source"]
  type: DiscoveredMcp["type"]
  /** "connected" | "error" | "pending" — pending = never tried yet. */
  status: "connected" | "error" | "pending"
  toolCount: number
  lastError?: string
  /** `live` re-reads the source harness config; `snapshot` uses the stored copy. */
  resolve?: "live" | "snapshot"
  /** Set when the last resolution could not use the live source / a secret. */
  stale?: { reason: string }
  /** Header/env KEY names held behind secret refs (never values). */
  secretRefKeys?: { headers?: string[]; env?: string[] }
  /** Set when the server wants a sign-in: who to ask, and the sentence to follow. */
  authRequired?: AuthRequiredHint
}

export interface CallResult {
  ok: true
  result: unknown
}
export interface CallError {
  ok: false
  error: string
  /** True when `error` is an answer to the call: the upstream's own error, a
   *  call that outlasted its timeout, or a refusal by this registry (allowTools,
   *  call guard). Unset when the upstream could not be reached. */
  answered?: true
}
export type ProxyCallOutcome = CallResult | CallError

/** Who is making an imported-MCP call, when the entry point knows. */
export interface ProxyCallContext {
  callerSessionId?: string
  /** The owner opening (`owner-opening:<account>`): no session made the call, and no human may be asked: the guard refuses what would ask. */
  ownerOpening?: string
  /** The owner's page: run right before the call is sent upstream (after the guard, the connection and any tool refresh); it throws to stop it. Never shown to the guard or the result hook. */
  recheck?: (signal?: AbortSignal) => Promise<void>
  signal?: AbortSignal
  /** Allowed local roots for local-file actions (session working directory / authorized directories). */
  allowedRoots?: readonly string[]
}

/**
 * Pre-dispatch hook consulted by every `callTool`. Returning `{allow:false}`
 * short-circuits the call with `reason` as its error; the upstream is never
 * contacted. `allow` may carry per-call `headers` (the caller session and node,
 * `caller-scope.ts`) that a connection opened for forwarding sends with that
 * call and no other. Unset by default, so a bare registry dispatches exactly
 * as before.
 */
export type ProxyCallGuard = (call: {
  alias: string
  toolName: string
  args: unknown
  context?: ProxyCallContext
  /** The import id the caller named it by, when `alias` is not that. Rules written on it still apply. */
  calledAs?: string
  /** The `server.identity` of the connection this call would be sent on, computed by the host. A guard only reads it. */
  serverIdentity?: string
}) => Promise<{ allow: true; headers?: Record<string, string>; identity?: string } | { allow: false; reason: string }>

/** What the daemon decided about one call to an import. */
export type ImportCallDecision =
  | {
      allow: true
      headers?: Record<string, string>
      /** The `server.identity` the rules read, when they read one: a call is sent only on the connection it describes. */
      identity?: string
      /** The identity of the connection the decision was taken on, when the daemon could name it: a local action runs on that one. */
      connection?: string
    }
  | { allow: false; reason: string }

/** A call from a phone (an owner's key, a link token) never has the daemon read a local file for it: the path would be the phone's to choose. */
export function phoneResolveRefusal(toolName: string, hint: unknown, context: ProxyCallContext | undefined): string | undefined {
  if (hint === undefined || context?.ownerOpening === undefined) return undefined
  return `tool "${toolName}" asks the daemon to read a client file (x-client-resolve), which a call from a phone may not use`
}

/**
 * Post-dispatch hook consulted by every successful `callTool`. It sees the
 * upstream result and may return a replacement (e.g. one carrying an approval
 * id). It must not throw; if it does, the registry keeps the original result.
 * Unset by default, so a bare registry returns exactly what the upstream sent.
 */
export type ProxyResultHook = (call: {
  alias: string
  toolName: string
  args: Record<string, unknown>
  result: unknown
  context?: ProxyCallContext
}) => Promise<unknown> | unknown

/** The AIP-76 event envelope, sent by an app's own server to the daemon. */
const AppEventNotificationSchema = NotificationSchema.extend({
  method: z.literal(APP_EVENT_NOTIFICATION_METHOD),
})

export interface McpProxyRegistryOptions {
  /** `http`/`sse` only: how long a cached `tools/list` stays fresh. */
  toolCacheTtlMs?: number
  /** Clock seam for tests. */
  now?: () => number
  /** How long `listAliases` (mcp_imported_status) waits on a stale refresh
   *  before answering from the cache, so a hung server cannot block status. */
  statusRefreshTimeoutMs?: number
}

/** True when the import's source-side `allowTools` lets `name` through
 *  (no list = unrestricted; an empty list = nothing). */
function importAllows(entry: Pick<ImportedMcpEntry, "allowTools">, name: string): boolean {
  if (!entry.allowTools) return true
  return matchesAnyToolPattern(new Set(entry.allowTools), name)
}

/** What of an import shapes its connection: any change in it means another connection. */
export function importShape(entry: ImportedMcpEntry): string {
  return JSON.stringify([entry.snapshot, entry.secretRefs, entry.resolve, entry.auth, entry.subsession, entry.appId, entry.localFiles])
}

/** What a call to `entry` would reach now: the shape it rests on, and the identity of that connection. Secrets
 *  are not read: the refs are part of the shape, and no keychain is needed to say which server it is. */
async function stateOf(entry: ImportedMcpEntry): Promise<{ server: string; identity: string | undefined }> {
  const resolved = await resolveImportConnection(entry)
  return {
    server: entry.resolve === "live" ? JSON.stringify([importShape(entry), resolved.config]) : importShape(entry),
    identity: identityOf(resolved, entry),
  }
}

/** The server a call to `entry` would go to now; a `live` entry's is read from its source. */
async function serverOf(entry: ImportedMcpEntry): Promise<string> {
  return (await stateOf(entry)).server
}

export class McpProxyRegistry {
  private callGuard: ProxyCallGuard | undefined
  private resultHook: ProxyResultHook | undefined
  private inputRequiredEngine: InputRequiredEngine | undefined
  private driveShareRelay: DriveShareRelay | undefined
  private driveShareBinding: DriveShareBinding | undefined
  private toolTimeoutResolver: ((alias: string, toolName: string) => number | undefined) | undefined
  private allowedRootsResolver: ((context: ProxyCallContext | undefined) => Promise<readonly string[]> | readonly string[]) | undefined
  private appEventSink: ((appId: string, params: unknown) => void) | undefined
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly statusRefreshTimeoutMs: number

  constructor(options: McpProxyRegistryOptions = {}) {
    this.ttlMs = options.toolCacheTtlMs ?? DEFAULT_TOOL_CACHE_TTL_MS
    this.now = options.now ?? Date.now
    this.statusRefreshTimeoutMs = options.statusRefreshTimeoutMs ?? 5_000
  }

  setCallGuard(guard: ProxyCallGuard | undefined): void {
    this.callGuard = guard
  }

  /** Resolve allowed local roots for a call (e.g. the caller session working directory). */
  setAllowedRootsResolver(
    resolver: ((context: ProxyCallContext | undefined) => Promise<readonly string[]> | readonly string[]) | undefined
  ): void {
    this.allowedRootsResolver = resolver
  }

  /** Where an app server's `notifications/events/event` goes. Only imports
   *  carrying an `appId` are listened to; the sink validates the event. */
  setAppEventSink(sink: ((appId: string, params: unknown) => void) | undefined): void {
    this.appEventSink = sink
  }

  /** Connect every import that belongs to an app now, so its events are heard
   *  without waiting for a first tool call. Best effort. */
  async connectAppImports(): Promise<void> {
    await this.ensureCurrent()
    const aliases = [...this.clients.values()].filter(c => c.entry.appId !== undefined && !c.client).map(c => c.entry.alias)
    await Promise.all(aliases.map(a => this.connectIfNeeded(a).catch(() => null)))
  }

  /** Per-tool call timeout, ahead of the import's `callTimeoutMs`: the daemon answers it from
   *  installed apps' `exposes.tools[].timeoutMs` for the `imported:<alias>/<tool>` id. */
  setToolTimeoutResolver(resolver: ((alias: string, toolName: string) => number | undefined) | undefined): void {
    this.toolTimeoutResolver = resolver
  }

  setResultHook(hook: ProxyResultHook | undefined): void {
    this.resultHook = hook
  }

  /** Engine used to relay an upstream `input_required` tool result to a human. */
  setInputRequiredEngine(engine: InputRequiredEngine | undefined): void {
    this.inputRequiredEngine = engine
  }

  setDriveShareRelay(relay: DriveShareRelay | undefined, binding: DriveShareBinding | undefined): void {
    this.driveShareRelay = relay
    this.driveShareBinding = binding
  }

  private clients = new Map<string, ProxyClient>()
  private lastMtimeMs = 0
  /** Sentinel so we know whether the file has *ever* been read.
   *  Distinguishes "file missing on first call" (legit empty state)
   *  from "we've read it before and it's gone" (treat as empty too,
   *  but only after closing live clients). */
  private hasReadOnce = false

  /**
   * Reload the imports file when its mtime has advanced. Avoids
   * repeated parsing when nothing changed — most calls are no-ops.
   * Disconnects clients whose import was removed; connects the new
   * set lazily (the first call that touches them).
   */
  async ensureCurrent(): Promise<void> {
    let mtimeMs = 0
    try {
      const st = await fs.stat(IMPORTED_MCPS_PATH())
      mtimeMs = st.mtimeMs
    } catch {
      // ENOENT — empty imports state. If we'd previously loaded
      // some, close them.
      mtimeMs = 0
    }
    if (this.hasReadOnce && mtimeMs === this.lastMtimeMs) {
      await this.invalidateLiveSources()
      return
    }

    const config = await loadImportedMcps().catch(() => ({
      version: 1 as const,
      imports: [] as ImportedMcpEntry[],
    }))
    const wantedIds = new Set(config.imports.map(e => e.id))

    // Drop clients for imports the user removed.
    for (const [id, c] of this.clients.entries()) {
      if (!wantedIds.has(id)) {
        await safeClose(c.client)
        this.clients.delete(id)
      }
    }
    // Add placeholders for new imports — connect lazily.
    for (const entry of config.imports) {
      const existing = this.clients.get(entry.id)
      if (existing) {
        // Snapshot may have changed (user re-imported same id with
        // different command). Detect by comparing serialised
        // snapshots; on mismatch, force reconnect. `subsession` is part
        // of the connection's shape: it decides whether per-call
        // headers (the AIP-59 token) reach the upstream, and that flag
        // is fixed when the client opens.
        if (importShape(existing.entry) !== importShape(entry)) {
          await safeClose(existing.client)
          this.clients.set(entry.id, freshPlaceholder(entry))
        } else {
          existing.entry = entry
        }
      } else {
        this.clients.set(entry.id, freshPlaceholder(entry))
      }
    }
    this.lastMtimeMs = mtimeMs
    this.hasReadOnce = true
    await this.invalidateLiveSources()
  }

  /**
   * For `live` entries, stat the source config file(s); an mtime change
   * closes the client and installs a fresh placeholder so the next call
   * re-resolves against the edited source. First sight only records the
   * signature.
   */
  private async invalidateLiveSources(): Promise<void> {
    for (const [id, c] of Array.from(this.clients.entries())) {
      if (c.entry.resolve !== "live") continue
      const paths = await liveSourcePaths(c.entry)
      const parts: string[] = []
      for (const p of paths) {
        try {
          parts.push(`${p}:${(await fs.stat(p)).mtimeMs}`)
        } catch {
          parts.push(`${p}:-`)
        }
      }
      const sig = parts.join("|")
      if (c.liveSig === undefined) {
        c.liveSig = sig
      } else if (c.liveSig !== sig) {
        await safeClose(c.client)
        const fresh = freshPlaceholder(c.entry)
        fresh.liveSig = sig
        this.clients.set(id, fresh)
      }
    }
  }

  /**
   * Lazy connect: the first call to `connectIfNeeded(alias)`
   * actually opens the transport + handshakes. Subsequent calls
   * reuse the live client, re-listing first when the cached list is
   * missing, expired (network TTL) or `refresh` is forced.
   */
  private async connectIfNeeded(
    alias: string,
    options?: { refresh?: boolean }
  ): Promise<ProxyClient | null> {
    await this.ensureCurrent()
    let handle = this.findByAlias(alias)
    if (!handle) return null
    if (!handle.client) {
      await this.connectOnce(handle)
      // `ensureCurrent` may have replaced the import's handle while the
      // connect was in flight; use whichever handle is live now.
      handle = this.findByAlias(alias) ?? handle
      if (!handle.client) return handle
    }
    if (options?.refresh || handle.tools === null || this.toolsStale(handle)) {
      await this.refreshTools(handle)
    }
    return handle
  }

  /** Coalesce concurrent connects of one handle into a single open+list. */
  private async connectOnce(handle: ProxyClient): Promise<void> {
    if (handle.connecting) return handle.connecting
    const attempt = this.openHandle(handle)
    handle.connecting = attempt
    try {
      await attempt
    } finally {
      if (handle.connecting === attempt) handle.connecting = null
    }
  }

  /** Open the transport, list tools, and publish the live client on `handle`.
   *  A failure leaves `lastError` and a null client so the next call retries. */
  private async openHandle(handle: ProxyClient): Promise<void> {
    let client: Client | null = null
    try {
      const opened = await openClient(handle.entry)
      client = opened.client
      handle.stale = opened.stale
      handle.originName = opened.originName
      // A transport that closes on its own (stdio process killed, socket
      // gone) calls `onclose` before any call can throw `Not connected`.
      // Drop the handle then, so status stops reporting `connected` and the
      // next read reconnects. Preserve the opener's handler (stdio pid).
      const previousOnClose = client.onclose
      let closed = false
      client.onclose = () => {
        closed = true
        previousOnClose?.()
        if (handle.client === client) {
          handle.client = null
          handle.identity = undefined
          handle.tools = null
          handle.readOnlyTools = undefined
          handle.toolsFetchedAt = 0
          handle.lastError = "connection closed"
          handle.lastErrorKind = "other"
        }
      }
      // Before the first `tools/list`: a server may emit an event while the
      // connection is still being set up, and the SDK drops a notification
      // that has no handler yet.
      const appId = handle.entry.appId
      if (appId !== undefined) {
        client.setNotificationHandler?.(AppEventNotificationSchema, n => {
          this.appEventSink?.(appId, n.params)
        })
      }
      // Eagerly fetch tools so listTools doesn't pay the round-trip
      // on next call. Cheap (single tools/list request). Publish the
      // client only once the list is in, so a concurrent caller never
      // sees a connected client with a null cache and starts a second
      // `tools/list` at connect time.
      const t = await client.listTools()
      if (closed) throw new Error("Not connected")
      // The import may have been removed, re-imported or invalidated while
      // this connect was in flight; never publish onto a detached handle.
      if (this.clients.get(handle.entry.id) !== handle) {
        await safeClose(client)
        return
      }
      handle.client = client
      handle.identity = opened.identity
      handle.tools = t.tools.map(toDescriptor)
      handle.readOnlyTools = readOnlyNames(t.tools)
      handle.toolsFetchedAt = this.now()
      handle.lastError = null
      handle.lastErrorKind = undefined
      // A server that advertises `tools.listChanged` (or sends it anyway)
      // invalidates our cache; the next read re-lists. Registered after the
      // first list so a racing notification cannot be overwritten by it.
      client.setNotificationHandler?.(ToolListChangedNotificationSchema, () => {
        handle.tools = null
        handle.readOnlyTools = undefined
        handle.toolsFetchedAt = 0
      })
    } catch (err) {
      await safeClose(client)
      handle.client = null
      handle.identity = undefined
      handle.tools = null
      handle.readOnlyTools = undefined
      handle.toolsFetchedAt = 0
      const failure = describeMcpFailure(err)
      handle.lastError = failure.message
      handle.lastErrorKind = failure.verdict
    }
  }

  /** Forget `client` only if it is still the handle's live client, so a late
   *  failure or close from an old connection never discards a newer one. */
  private forgetClient(
    handle: ProxyClient,
    client: Client | null,
    error?: string,
    errorKind?: McpFailureVerdict
  ): void {
    if (client === null || handle.client !== client) return
    handle.client = null
    handle.identity = undefined
    handle.tools = null
    handle.readOnlyTools = undefined
    handle.toolsFetchedAt = 0
    if (error !== undefined) {
      handle.lastError = error
      handle.lastErrorKind = errorKind ?? "other"
    }
  }

  /** Close and drop `client` if it is still the handle's live connection. */
  private async dropClient(
    handle: ProxyClient,
    client: Client,
    error: string,
    errorKind: McpFailureVerdict = "other"
  ): Promise<void> {
    const isCurrent = handle.client === client
    if (isCurrent) this.forgetClient(handle, client, error, errorKind)
    await safeClose(client)
  }

  /** Reconnect after a dead link or an authentication failure. A known 403 is
   *  a refusal of the action on a live connection: keep it and do not touch
   *  credentials. Without a structured status, keep the message-shape rules. */
  private shouldDropFailure(err: unknown, failure: McpFailure): boolean {
    if (isMcpOAuthUnavailableError(err) || isMcpOAuthTokensRefusedError(err)) return true
    if (failure.status !== undefined) return failure.verdict === "auth_required"
    if (failure.verdict === "auth_required") return true
    return DEAD_CONNECTION_RE.test(failure.message)
  }

  /** Re-list one connection's tools, coalescing concurrent callers. A failed
   *  refresh keeps the connection unless it died, but surfaces the failure on
   *  the handle (including a 403 refusal of `tools/list`). */
  private async refreshTools(handle: ProxyClient): Promise<void> {
    if (handle.refreshing) return handle.refreshing
    handle.refreshing = (async () => {
      const client = handle.client
      if (!client) return
      try {
        const t = await client.listTools()
        // The handle may have been reset/invalidated while the list was in
        // flight; never overwrite a newer connection's cache with this list.
        if (handle.client !== client) return
        handle.tools = t.tools.map(toDescriptor)
        handle.readOnlyTools = readOnlyNames(t.tools)
        handle.toolsFetchedAt = this.now()
        handle.lastError = null
        handle.lastErrorKind = undefined
      } catch (err) {
        const failure = describeMcpFailure(err)
        const msg = failure.message
        // A 403 refuses this list/action, not the connection: keep the client,
        // but record the refusal so callers do not report a successful stale read.
        if (handle.client === client) {
          handle.lastError = msg
          handle.lastErrorKind = failure.verdict
        }
        if (this.shouldDropFailure(err, failure)) {
          await this.dropClient(handle, client, msg, failure.verdict)
        }
      }
    })().finally(() => {
      handle.refreshing = null
    })
    return handle.refreshing
  }

  /** Refresh with a status-only deadline: a hung server must not block
   *  `mcp_imported_status`, which used to be a pure in-memory read. The
   *  refresh keeps running and updates the cache if it eventually lands. */
  private async boundedRefresh(handle: ProxyClient): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(resolve, this.statusRefreshTimeoutMs)
      timer.unref?.()
    })
    try {
      await Promise.race([this.refreshTools(handle), deadline])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** A network cache older than the TTL is stale; stdio is not TTL'd (its
   *  process death is already a visible disconnect). */
  private toolsStale(handle: ProxyClient): boolean {
    if (handle.entry.snapshot.type !== "http" && handle.entry.snapshot.type !== "sse") {
      return false
    }
    return this.now() - (handle.toolsFetchedAt ?? 0) > this.ttlMs
  }

  /**
   * Drop one import's pooled client and cache so the next read reconnects and
   * re-lists. `mcp_import` of an existing id calls this: re-saving an
   * unchanged snapshot leaves `ensureCurrent`'s cache untouched, which is how
   * a re-import could still report the old tool count.
   */
  async invalidate(importIdOrAlias: string): Promise<void> {
    await this.ensureCurrent()
    const handle = this.findByAlias(importIdOrAlias)
    if (!handle) return
    // Reconnect signal (D3): before any await, make continuations for this import unusable.
    this.driveShareRelay?.onImportReconnected(handle.entry.id)
    await safeClose(handle.client)
    const fresh = freshPlaceholder(handle.entry)
    if (handle.liveSig !== undefined) fresh.liveSig = handle.liveSig
    if (handle.originName !== undefined) fresh.originName = handle.originName
    this.clients.set(handle.entry.id, fresh)
  }

  /** Find a client handle by alias *or* import id (defensive — agents
   *  sometimes pass the id from `mcp_imported_list`). */
  /** Entry by import id (for relay revalidation). */
  getEntryById(importId: string): ImportedMcpEntry | undefined {
    return this.clients.get(importId)?.entry
  }

  private findByAlias(aliasOrId: string): ProxyClient | undefined {
    for (const c of this.clients.values()) {
      if (c.entry.alias === aliasOrId) return c
      if (c.entry.id === aliasOrId) return c
    }
    return undefined
  }

  async listAliases(): Promise<ProxyAliasSummary[]> {
    await this.ensureCurrent()
    // Status is one of the "moments that matter": re-list a connected network
    // import whose cached list has outlived its TTL, so the reported
    // toolCount matches a server that restarted with a new tool set.
    await Promise.all(
      Array.from(this.clients.values()).map(c => {
        if (!c.client) return Promise.resolve()
        if (c.tools !== null && !this.toolsStale(c)) return Promise.resolve()
        return this.boundedRefresh(c)
      })
    )
    const neverConnected = new Map(
      await Promise.all(
        Array.from(this.clients.values()).map(
          async c => [c.entry.id, !c.client && !c.lastError && (await lacksOAuthLogin(c.entry))] as const
        )
      )
    )
    return Array.from(this.clients.values()).map(c => ({
      alias: c.entry.alias,
      importId: c.entry.id,
      source: c.entry.snapshot.source,
      type: c.entry.snapshot.type,
      status: c.client
        ? "connected"
        : c.lastError
          ? "error"
          : "pending",
      toolCount: c.tools?.filter(t => importAllows(c.entry, t.name)).length ?? 0,
      ...(c.lastError ? { lastError: c.lastError } : {}),
      ...((!c.client && c.lastError && isRemote(c.entry) &&
        (c.lastErrorKind !== undefined
          ? c.lastErrorKind === "auth_required"
          : looksLikeAuthFailure(c.lastError))) ||
      neverConnected.get(c.entry.id)
        ? { authRequired: authRequiredHint(c.entry.alias) }
        : {}),
      ...(c.entry.resolve ? { resolve: c.entry.resolve } : {}),
      ...(c.stale ? { stale: c.stale } : {}),
      ...(secretRefKeys(c.entry) ? { secretRefKeys: secretRefKeys(c.entry) } : {}),
    }))
  }

  async listTools(
    alias: string
  ): Promise<{ ok: true; tools: ProxyToolDescriptor[] } | { ok: false; error: string }> {
    const handle = await this.connectIfNeeded(alias)
    if (!handle) return { ok: false, error: `unknown alias "${alias}"` }
    if (!handle.client || !handle.tools || handle.lastError) {
      return {
        ok: false,
        error: handle.lastError ?? "client not connected",
      }
    }
    return { ok: true, tools: handle.tools.filter(t => importAllows(handle.entry, t.name)) }
  }

  /** The cached `readOnlyHint` of one tool; undefined when the list is not cached or silent. */
  cachedReadOnlyHint(alias: string, toolName: string): boolean | undefined {
    const handle = this.findByAlias(alias)
    if (!handle?.tools || !handle.readOnlyTools) return undefined
    return handle.readOnlyTools.has(toolName) ? true : undefined
  }

  /** The ONE decision for a call to an import: its `allowTools`, then the call guard. The guard may wait for a
   *  human, so the list and the server are read again after its yes. */
  private async decideCall(
    alias: string,
    entry: ImportedMcpEntry,
    toolName: string,
    args: unknown,
    context: ProxyCallContext | undefined,
    /**
     * The identity of the connection the call will be sent on, when the caller holds it itself (the MCP Apps host) or
     * knows there is none (a local action goes to no server). Given, it is what the rules read even when `undefined`:
     * an unknown identity never falls back to this import's.
     */
    onConnection?: { identity: string | undefined }
  ): Promise<ImportCallDecision> {
    const notListed = (of: ImportedMcpEntry): ImportCallDecision =>
      ({ allow: false, reason: `tool "${toolName}" is not available on import "${of.alias}" (not in its allowTools)` })
    if (!importAllows(entry, toolName)) return notListed(entry)
    if (!this.callGuard) return { allow: true }
    const state = await stateOf(entry)
    const identity = onConnection === undefined ? state.identity : onConnection.identity
    // An import is judged under its alias, however the caller named it.
    const verdict = await this.callGuard({
      alias: entry.alias,
      toolName,
      args,
      ...(identity !== undefined ? { serverIdentity: identity } : {}),
      ...(context ? { context } : {}),
      ...(entry.alias !== alias ? { calledAs: alias } : {}),
    })
    if (!verdict.allow) return verdict
    await this.ensureCurrent()
    const current = this.clients.get(entry.id)?.entry
    if (!current) return { allow: false, reason: `import "${entry.alias}" no longer exists; nothing was sent.` }
    if (!importAllows(current, toolName)) return notListed(current)
    if ((await serverOf(current)) !== state.server) {
      return { allow: false, reason: `import "${entry.alias}" changed while the call was being decided; nothing was sent.` }
    }
    return { ...verdict, ...(state.identity !== undefined ? { connection: state.identity } : {}) }
  }

  /** The imports whose decision also covers a server configured elsewhere: same name (the import's, or the one it
   *  had at its source), or same server (`sameDecidedServer`). */
  async governingImports(
    name: string,
    config: Pick<DiscoveredMcp, "type" | "url" | "command" | "args">
  ): Promise<Array<{ id: string; shape: string }>> {
    await this.ensureCurrent()
    const server = config as DiscoveredMcp
    // One scan of the sources for all the `live` imports that need it.
    let scan: Promise<DiscoveredMcp[]> | undefined
    const discover = (): Promise<DiscoveredMcp[]> => (scan ??= discoverMcps())
    const found: Array<{ id: string; shape: string }> = []
    for (const { entry } of this.clients.values()) {
      const matches =
        entry.alias === name ||
        entry.origin?.name === name ||
        sameDecidedServer(server, entry.snapshot) ||
        (entry.resolve === "live" &&
          sameDecidedServer(server, (await resolveImportConnection(entry, undefined, { discover })).config as DiscoveredMcp))
      if (matches) found.push({ id: entry.id, shape: importShape(entry) })
    }
    return found
  }

  /** `callTool`'s decision for a caller holding its own connection to the import
   *  (the MCP Apps host). Nothing is connected; the list is read now. */
  async authorizeImport(
    importId: string,
    toolName: string,
    args: unknown,
    context: ProxyCallContext | undefined,
    /** `importShape` of the entry the caller's connection was built for. */
    resolvedShape: string,
    /** The identity of the connection the caller holds itself (`resolved.config`); `{ identity: undefined }` when it has none. */
    onConnection?: { identity: string | undefined }
  ): Promise<ImportCallDecision> {
    await this.ensureCurrent()
    const entry = this.clients.get(importId)?.entry
    if (!entry) return { allow: false, reason: `import "${importId}" no longer exists` }
    if (importShape(entry) !== resolvedShape) {
      return { allow: false, reason: `import "${entry.alias}" changed while the call was being decided; nothing was sent.` }
    }
    // This caller sends the call itself: the companion program, the path check and the fingerprint would all be skipped.
    if (localFileActionFor(entry.localFiles, toolName)) {
      return { allow: false, reason: `tool "${toolName}" of import "${entry.alias}" is a local file action, which an app page may not use; nothing was sent.` }
    }
    if (entry.snapshot.url === DRIVE_SHARE_ENDPOINT && toolName === DRIVE_SHARE_TOOL) {
      return { allow: false, reason: "share_file on the official Google Drive import is not available on this surface; nothing was sent." }
    }
    return this.decideCall(entry.alias, entry, toolName, args, context, onConnection)
  }

  /** What a call to `toolName` rests on, read now: the import's shape and server. Undefined once the import
   *  is gone or no longer lists the tool. Compared by a caller that sends the call itself, after its decision. */
  async importState(importId: string, toolName: string): Promise<string | undefined> {
    await this.ensureCurrent()
    const entry = this.clients.get(importId)?.entry
    return entry && importAllows(entry, toolName) ? serverOf(entry) : undefined
  }

  /** Which of an import's tools may be shown, read now; none once it is removed. */
  async importFilter(importId: string): Promise<(toolName: string) => boolean> {
    await this.ensureCurrent()
    const entry = this.clients.get(importId)?.entry
    return name => entry !== undefined && importAllows(entry, name)
  }

  async callTool(
    alias: string,
    toolName: string,
    args: unknown,
    callContext?: ProxyCallContext
  ): Promise<ProxyCallOutcome> {
    const { recheck, signal: recheckSignal, ...who }: ProxyCallContext = callContext ?? {}
    const context = callContext === undefined ? undefined : who
    // Source-side allow-list: checked before the guard and before any
    // connection, so a refused tool never reaches the upstream.
    await this.ensureCurrent()
    const target = this.findByAlias(alias)
    // A name no import has is refused before the guard: one created while it waited would not have its list read.
    if (!target) return { ok: false, error: `unknown alias "${alias}"` }

    // Drive share relay (D3): share_file on the official destination never goes through the legacy SDK path.
    if (target.entry.snapshot.url === DRIVE_SHARE_ENDPOINT && toolName === DRIVE_SHARE_TOOL) {
      if (!(this.driveShareBinding && isOfficialDriveShareTarget(this.driveShareBinding, target.entry) && this.driveShareRelay && context?.callerSessionId && !context?.ownerOpening)) {
        return { ok: false, error: "share_file on the official Google Drive import is only available through the activated relay for an attested session; nothing was sent.", answered: true }
      }
      const relayResult = await this.driveShareRelay.maybeHandle({ alias, entry: target.entry, toolName, args, context })
      return relayResult ?? { ok: false, error: "the Drive share relay refused the call; nothing was sent.", answered: true }
    }

    // Local-file action: compute size + SHA-256 BEFORE the guard/card and add
    // them to the arguments (the agreement is about this content).
    const localFile = localFileActionFor(target.entry.localFiles, toolName)
    let effectiveArgs: unknown = args
    let preparedLocal: PreparedLocalFileAction | undefined
    if (localFile) {
      if (!importAllows(target.entry, toolName)) {
        return { ok: false, error: `tool "${toolName}" is not available on import "${target.entry.alias}" (not in its allowTools)`, answered: true }
      }
      if (context?.ownerOpening !== undefined) {
        return { ok: false, error: `tool "${toolName}" reads a local file, which a call from a phone may not use`, answered: true }
      }
      const allowedRoots = context?.allowedRoots ?? (await this.allowedRootsResolver?.(context)) ?? []
      const prepared = await prepareLocalFileAction(localFile, args, allowedRoots)
      if (!prepared.ok) return { ok: false, error: prepared.error, answered: true }
      preparedLocal = prepared.prepared
      effectiveArgs = preparedLocal.args
    }

    // A local action runs a companion program instead of calling the server: the connection says nothing about it.
    const verdict = await this.decideCall(alias, target.entry, toolName, effectiveArgs, context, localFile ? { identity: undefined } : undefined)
    if (!verdict.allow) return { ok: false, error: verdict.reason, answered: true }
    const callHeaders = verdict.headers

    if (localFile && preparedLocal) {
      // Re-read after the guard wait: do not run a stale companion config.
      await this.ensureCurrent()
      const current = this.clients.get(target.entry.id)?.entry
      if (!current) return { ok: false, error: `import "${target.entry.alias}" no longer exists; nothing was sent.`, answered: true }
      if (!importAllows(current, toolName)) {
        return { ok: false, error: `tool "${toolName}" is not available on import "${current.alias}" (not in its allowTools)`, answered: true }
      }
      const currentLocal = localFileActionFor(current.localFiles, toolName)
      if (!currentLocal || JSON.stringify(currentLocal) !== JSON.stringify(localFile) || JSON.stringify(current.localFiles) !== JSON.stringify(target.entry.localFiles)) {
        return { ok: false, error: `import "${target.entry.alias}" changed while the call was being decided; nothing was sent.`, answered: true }
      }
      // The action runs from the entry the decision read, and on no other connection.
      if (verdict.connection !== undefined && (await importIdentity(current)) !== verdict.connection) {
        return { ok: false, error: `import "${target.entry.alias}" changed while the call was being decided; nothing was sent.`, answered: true }
      }
      let accessToken: string | undefined
      if (currentLocal.accessEnv && current.auth?.type === "oauth" && current.snapshot.url) {
        try {
          const io = fromCredentialDeps()
          accessToken = await getFreshMcpOAuthAccessToken({
            importId: current.id,
            alias: current.alias,
            serverUrl: current.snapshot.url,
            ...(current.auth.scope ? { scope: current.auth.scope } : {}),
            ...(io ? { io } : {}),
          })
        } catch (err) {
          const failure = describeMcpFailure(err)
          return { ok: false, error: failure.message, answered: true }
        }
      }
      // The owner's page: access is read again right before the action leaves.
      if (recheck) await recheck(recheckSignal)
      const outcome = await runLocalFileAction({ action: currentLocal, prepared: preparedLocal, accessToken, signal: recheckSignal, timeoutMs: current.callTimeoutMs ?? 120_000 })
      if (outcome.ok && this.resultHook) {
        try {
          const hooked = await this.resultHook({
            alias,
            toolName,
            args: asObject(effectiveArgs),
            result: outcome.result,
            ...(context ? { context } : {}),
          })
          return { ok: true, result: hooked }
        } catch {
          return outcome
        }
      }
      return outcome
    }

    // By the id that was decided: the alias may have passed to another import meanwhile.
    const handle = await this.connectIfNeeded(target.entry.id)
    if (!handle) return { ok: false, error: `unknown alias "${alias}"` }
    if (!handle.client) {
      return {
        ok: false,
        error: handle.lastError ?? "client not connected",
      }
    }
    // A name the cache does not know: the server may have added tools since
    // the last list (a restart on a stateless transport is invisible), so
    // re-list before forwarding.
    if (handle.tools && !handle.tools.some(t => t.name === toolName)) {
      await this.refreshTools(handle)
    }
    // The refresh above may have dropped a dead connection; re-check before
    // capturing the client for the call.
    const client = handle.client
    if (!client) {
      return {
        ok: false,
        error: handle.lastError ?? "client not connected",
      }
    }
    // The decision read one server: this connection is that one, or nothing is sent.
    if (verdict.identity !== undefined && handle.identity !== verdict.identity) {
      await this.dropClient(handle, client, "the connection changed since the call was decided")
      return { ok: false, error: `import "${target.entry.alias}" changed while the call was being decided; nothing was sent.`, answered: true }
    }
    const hint = handle.tools
      ?.find(t => t.name === toolName)
      ?._meta?.["x-client-resolve"] as
      | { read: string; inject: string }
      | undefined
    const phoneRefusal = phoneResolveRefusal(toolName, hint, context)
    if (phoneRefusal) return { ok: false, error: phoneRefusal, answered: true }
    const resolved = await applyClientResolve(hint, args)
    // The owner's page: access is read again right before the call leaves; a refusal throws and nothing is sent.
    if (recheck) await recheck(recheckSignal)
    try {
      const params = {
        name: toolName,
        arguments:
          resolved && typeof resolved === "object"
            ? (resolved as Record<string, unknown>)
            : {},
      }
      // Timeout precedence: the tool's own (an installed app's `exposes.tools[].timeoutMs`),
      // then the import's `callTimeoutMs`, then the SDK default. It is passed only when set,
      // so the call keeps the exact one-argument shape for every other import and tool.
      // Only a call the wrapper may detach (trusted caller, outside the floor) raises it, and it
      // then carries the wrapper's abort signal so a cancelled job or request stops the upstream call.
      const detachCtx = currentDetachContext()
      const callTimeoutMs =
        this.toolTimeoutResolver?.(handle.entry?.alias ?? alias, toolName) ??
        handle.entry?.callTimeoutMs ??
        // A call that may detach must outlive the SDK's 60 s default (tool-call detach, 3.3).
        (detachCtx ? DETACHABLE_CALL_TIMEOUT_MS : undefined)
      const result = await withCallHeaders(callHeaders, () =>
        callTimeoutMs !== undefined
          ? client.callTool(params, undefined, {
              timeout: callTimeoutMs,
              ...(detachCtx ? { signal: detachCtx.signal } : {}),
              // The timeout counts time WITHOUT progress (AIP-53 call timeout): a progress
              // notification restarts it. The SDK only honours that with a progress callback.
              resetTimeoutOnProgress: true,
              onprogress: () => {},
            })
          : client.callTool(params),
      )
      // input_required (MRTR) from a non-protected import: relay to a human and replay once.
      if ((result as unknown as { resultType?: string })?.resultType === "input_required") {
        if (!this.inputRequiredEngine) {
          return { ok: false, error: "server requested human input (input_required) but this daemon has no approvals engine; nothing was sent.", answered: true }
        }
        const requester = context?.callerSessionId ? { sessionId: context.callerSessionId } : { operator: true as const }
        const handled = await handleInputRequired(this.inputRequiredEngine, {
          alias,
          toolName,
          args: params.arguments,
          requester,
          importId: handle.entry.id,
        }, result, { continuations: inputRequiredContinuations, signal: detachCtx?.signal })
        if (!handled.handled) {
          return { ok: false, error: "server requested human input (input_required) but the request could not be interpreted; nothing was sent.", answered: true }
        }
        if (!handled.ok) {
          return { ok: false, error: handled.reason, answered: true }
        }
        const cont = inputRequiredContinuations.reserve(handled.continuationId)
        if (!cont) {
          return { ok: false, error: "input_required continuation is no longer available; nothing was sent.", answered: true }
        }
        try {
          const replayParams = {
            name: toolName,
            arguments: (params.arguments ?? {}) as Record<string, unknown>,
            requestState: cont.requestState,
            inputResponses: handled.inputResponses,
          }
          const replay = await withCallHeaders(callHeaders, () =>
            callTimeoutMs !== undefined
              ? client.callTool(replayParams as never, undefined, {
                  timeout: callTimeoutMs,
                  ...(detachCtx ? { signal: detachCtx.signal } : {}),
                  resetTimeoutOnProgress: true,
                  onprogress: () => {},
                })
              : client.callTool(replayParams as never),
          )
          inputRequiredContinuations.markSent(cont.id)
          if ((replay as unknown as { resultType?: string })?.resultType === "input_required") {
            return { ok: false, error: "server requested human input again after a confirmed replay; refused (repeated input_required).", answered: true }
          }
          return { ok: true, result: replay }
        } catch (err) {
          inputRequiredContinuations.markSent(cont.id)
          const failure = describeMcpFailure(err)
          return { ok: false, error: failure.message, answered: true }
        }
      }
      // The SDK surfaces an unknown tool as an `isError` result rather than
      // a thrown error; either way, drop the cache so the next read re-lists.
      if (resultIsUnknownTool(result)) {
        handle.tools = null
        handle.readOnlyTools = undefined
        handle.toolsFetchedAt = 0
        await this.refreshTools(handle)
      }
      let finalResult: unknown = result
      if (this.resultHook) {
        try {
          finalResult = await this.resultHook({
            alias,
            toolName,
            args: params.arguments,
            result,
            ...(context ? { context } : {}),
          })
        } catch {
          // A hook failure must never turn a successful call into an error.
          finalResult = result
        }
      }
      return { ok: true, result: finalResult }
    } catch (err) {
      // Mark the client as dirty — the connection may have died
      // mid-call (process crash, http server restart). The next call
      // re-opens via connectIfNeeded. A known 403 is an action refusal on a
      // live connection: keep it, and never classify by its body text.
      const failure = describeMcpFailure(err)
      const msg = failure.message
      if (failure.verdict === "other" && isUnknownToolError(msg)) {
        handle.tools = null
        handle.readOnlyTools = undefined
        handle.toolsFetchedAt = 0
        await this.refreshTools(handle)
      } else if (this.shouldDropFailure(err, failure)) {
        await this.dropClient(handle, client, msg, failure.verdict)
      }
      const answered = failure.status !== undefined || !isTransportFailure(err)
      return { ok: false, error: msg, ...(answered ? { answered: true as const } : {}) }
    }
  }

  /**
   * Relay one `resources/read` to an import. No allowlist here: the caller
   * (the /mcp gateway's exposed resources) decides which URIs may reach it.
   */
  async readResource(
    alias: string,
    uri: string,
  ): Promise<{ ok: true; result: ReadResourceResult } | { ok: false; error: string }> {
    const handle = await this.connectIfNeeded(alias)
    if (!handle) return { ok: false, error: `unknown alias "${alias}"` }
    const client = handle.client
    if (!client) return { ok: false, error: handle.lastError ?? "client not connected" }
    try {
      return { ok: true, result: await client.readResource({ uri }) }
    } catch (err) {
      const failure = describeMcpFailure(err)
      const msg = failure.message
      if (this.shouldDropFailure(err, failure)) {
        await this.dropClient(handle, client, msg, failure.verdict)
      }
      return { ok: false, error: msg }
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all(
      Array.from(this.clients.values()).map(c => safeClose(c.client))
    )
    this.clients.clear()
  }
}

/**
 * True when a failed `tools/call` never got an answer. The SDK throws an
 * `McpError` for a JSON-RPC error reply, and also for a closed connection:
 * that one is told apart by its message, since a server may pick the same code.
 */
function isTransportFailure(err: unknown): boolean {
  if (!(err instanceof McpError)) return true
  return (
    err.code === ErrorCode.ConnectionClosed &&
    err.message === `MCP error ${ErrorCode.ConnectionClosed}: Connection closed`
  )
}

/**
 * Generic client-side file resolution driven by the upstream tool's
 * `_meta["x-client-resolve"]` hint: `{ read: "<path-field>", inject: "<data-field>" }`.
 *
 * When the hint is present and `args[read]` is a local path whose `args[inject]`
 * is not yet set, the proxy reads the file on the client machine, base64-encodes
 * it, and injects it before forwarding — zero context tokens, works even when
 * the MCP server is remote. Any tool from any server can opt in by declaring
 * `x-client-resolve` in its `_meta`.
 */
async function applyClientResolve(
  hint: { read: string; inject: string } | undefined,
  args: unknown
): Promise<unknown> {
  if (!hint) return args
  if (!args || typeof args !== "object") return args
  const a = args as Record<string, unknown>
  if (typeof a[hint.read] !== "string" || a[hint.inject] !== undefined)
    return args
  try {
    const bytes = await fs.readFile(a[hint.read] as string)
    return { ...a, [hint.inject]: bytes.toString("base64") }
  } catch {
    return args
  }
}

function freshPlaceholder(entry: ImportedMcpEntry): ProxyClient {
  return { entry, client: null, tools: null, lastError: null }
}

function readOnlyNames(tools: ReadonlyArray<{ name: string; annotations?: { readOnlyHint?: boolean } }>): Set<string> {
  return new Set(tools.filter(t => t.annotations?.readOnlyHint === true).map(t => t.name))
}

function asObject(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {}
  return args as Record<string, unknown>
}

function toDescriptor(tool: {
  name: string
  description?: string
  inputSchema?: unknown
  _meta?: Record<string, unknown>
}): ProxyToolDescriptor {
  return {
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    // Flatten provable leaf anyOf/oneOf property unions: a client like
    // Antigravity's `agy` drops such a property, leaving the tool visible but
    // not callable (agentpush `to`/`cc`/`bcc`). See `mcp/tool-schema.ts`.
    ...(tool.inputSchema ? { inputSchema: flattenLeafTypeUnions(tool.inputSchema) } : {}),
    ...(tool._meta ? { _meta: tool._meta } : {}),
  }
}

/**
 * Whether per-call headers reach this import. Loopback servers and imports
 * that opted in with `forwardCaller` always did; an AIP-59 import
 * (`subsession: "aip-59"`) needs them too, since its sub-session token
 * travels as a per-call header and its server is usually remote.
 */
export function forwardsCallHeaders(
  entry: Pick<ImportedMcpEntry, "forwardCaller" | "subsession">,
  config: Parameters<typeof shouldForwardCallerHeaders>[0],
): boolean {
  return shouldForwardCallerHeaders(config, entry.forwardCaller === true || entry.subsession === "aip-59")
}

/**
 * Open a transport for a discovered MCP. stdio spawns the command;
 * http/sse open over the network. Returns a connected `Client` on
 * success; throws with a useful message on failure.
 */
async function openClient(entry: ImportedMcpEntry): Promise<{
  client: Client
  stale?: { reason: string }
  originName?: string
  /** `server.identity` of the configuration the client was opened from. */
  identity?: string
}> {
  const credDeps = getMcpCredentialDeps()
  const { config, stale, origin } = await resolveImportConnection(entry, credDeps)
  const identity = identityOf({ config, ...(stale ? { stale } : {}) }, entry)
  const client = await openMcpClient(config, {
    label: `import "${entry.alias}"`,
    // claude-code `.mcp.json` semantics; parity with McpClientPool.
    expandHeaders: true,
    forwardCallHeaders: forwardsCallHeaders(entry, config),
    // Pass explicitly rather than relying on `openMcpClient`'s own
    // `getMcpCredentialDeps()` fallback: this module and `serve.ts`'s
    // `setMcpCredentialDeps` call happen to share a bundle today (both
    // flow through the `./index` tsup entry), but that's an accident of
    // bundling, not a guarantee — see `createDaemonOAuthProvider`.
    ...(credDeps.resolveMcpSecret && credDeps.storeMcpSecret
      ? { oauthSecrets: { read: credDeps.resolveMcpSecret, write: credDeps.storeMcpSecret } }
      : {}),
  })
  return {
    client,
    ...(stale ? { stale } : {}),
    ...(origin ? { originName: origin.name } : {}),
    // Computed from the configuration that has just served to open: the connection this client really is.
    ...(identity !== undefined ? { identity } : {}),
  }
}
