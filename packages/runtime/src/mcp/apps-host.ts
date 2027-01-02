/**
 * McpAppsHostService — the daemon as the MCP client that fetches MCP App
 * UIs (spec 2026-01-26) on behalf of a session's chat UI.
 *
 * In a session the MCP client is the harness (claude-code, codex, …); it
 * keeps a tool's `_meta.ui.resourceUri` and the `ui://` resource to itself,
 * and the transcript only carries `mcp__<server>__<tool>` + input + result.
 * So the chat asks the daemon, which resolves `<server>` for that session
 * (mcp/app-resolve.ts), connects through a config-keyed pool
 * (mcp/client-pool.ts), and answers three questions:
 *
 *   uiIndex   which of this server's tools declare a UI (+ app-only tools)
 *   readUi    the HTML + `_meta.ui` of one of those `ui://` resources
 *   callTool  an iframe-initiated `tools/call`, allowlisted and recorded
 *
 * None of these throw: every failure is a `status` (or an `isError`
 * result). Failures are cached per (session, alias) for 60s so a
 * transcript full of calls to a dead server costs one attempt a minute.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import type { McpClientPool, PooledMcpClient } from "./client-pool.js"
import { asAppCall } from "../operator-proof/app-call.js"
import type { McpServerConfigSource, ResolvedMcpServer } from "./app-resolve.js"
import { authRequiredHint, describeMcpFailure, type AuthRequiredHint } from "./auth-required.js"
import { callerSessionIdFromMcpPath, targetsDaemonGateway, targetsDaemonImportedPassthrough } from "../spawn/session-spawn/mcp-mounts.js"
import { phoneResolveRefusal, type McpProxyRegistry, type ProxyCallContext } from "./proxy.js"
import { serverIdentity } from "./server-identity.js"

export type McpAppServerStatus =
  | "ok"
  | "unresolved"
  | "unreachable"
  | "auth_required"
  | "refused"

export interface McpAppUiIndex {
  server: string
  status: McpAppServerStatus
  tools: Array<{ name: string; resourceUri: string; appOnly: boolean }>
  appOnlyTools: string[]
  /** Every tool name the server declared in `tools/list`, UI or not. */
  allToolNames: string[]
  /** Tools whose `_meta.ui.visibility` excludes `"app"` — refused to app UIs. */
  notAppVisibleTools: string[]
  error?: string
  /** The calling session may not use the named session: not a server that is missing. */
  refused?: true
  source?: McpServerConfigSource
  /** With `status: "auth_required"` on an imported server: who to ask and how. */
  authRequired?: AuthRequiredHint
}

export interface McpAppUiCsp {
  connectDomains?: string[]
  resourceDomains?: string[]
  frameDomains?: string[]
  baseUriDomains?: string[]
}

export interface McpAppUi {
  resourceUri: string
  html: string
  mimeType: string
  csp?: McpAppUiCsp
  permissions?: Record<string, unknown>
  prefersBorder?: boolean
  domain?: string
}

export interface McpAppUiReadError {
  error: string
  status: McpAppServerStatus
  refused?: true
  authRequired?: AuthRequiredHint
}

/** Durable record of an iframe-initiated call, appended to the session's
 *  events.jsonl as `kind: "mcp_app_tool_call"`. Never carries args or
 *  results. */
export interface McpAppToolCallRecord {
  server: string
  tool: string
  originToolCallId: string
  isError: boolean
  durationMs: number
}

export interface McpAppsHostDeps {
  pool: McpClientPool
  /** The proxy registry's decision and tool list for a server that is an import. */
  imports: Pick<McpProxyRegistry, "authorizeImport" | "importFilter" | "governingImports" | "importState">
  /** This daemon's own `/mcp`: a server that is this one is only reached under the caller's own identity. */
  daemonMcpUrl?: string
  /** Resolve `alias` for a session. `undefined` = unknown session. */
  resolve(sessionId: string, alias: string): Promise<ResolvedMcpServer | null | undefined>
  /** Append the call record to the session's event log. */
  recordToolCall?(sessionId: string, record: McpAppToolCallRecord): void
  /** Tool name the transcript recorded for a tool-call id (the card that
   *  hosts the iframe), e.g. `mcp__acme__acme_dashboard`. */
  lookupToolCallName?(sessionId: string, toolCallId: string): Promise<string | undefined>
  /** Default 60s. */
  negativeTtlMs?: number
  now?: () => number
}

const DEFAULT_NEGATIVE_TTL_MS = 60_000

interface CacheEntry<T> {
  at: number
  value: T
}

export class McpAppsHostService {
  private readonly negative = new Map<string, CacheEntry<McpAppUiIndex>>()
  private readonly resolved = new Map<string, CacheEntry<ResolvedMcpServer>>()
  private readonly ttl: number
  private readonly now: () => number

  constructor(private readonly deps: McpAppsHostDeps) {
    this.ttl = deps.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS
    this.now = deps.now ?? Date.now
  }

  async uiIndex(sessionId: string, server: string): Promise<McpAppUiIndex> {
    return (await this.connect(sessionId, server)).index
  }

  async readUi(
    sessionId: string,
    server: string,
    resourceUri: string
  ): Promise<McpAppUi | McpAppUiReadError> {
    const { index, client } = await this.connect(sessionId, server)
    if (index.status !== "ok" || !client) {
      return {
        error: index.error ?? `server "${server}" is ${index.status}`,
        status: index.status,
        ...(index.authRequired ? { authRequired: index.authRequired } : {}),
      }
    }
    if (!index.tools.some(t => t.resourceUri === resourceUri)) {
      return {
        error: `resourceUri "${resourceUri}" is not declared by any tool of server "${server}"`,
        status: "ok",
      }
    }
    try {
      const read = await client.readResource(resourceUri)
      const content = read.contents[0]
      if (!content) {
        return { error: `resources/read "${resourceUri}" returned no contents`, status: "ok" }
      }
      const html =
        "text" in content && typeof content.text === "string"
          ? content.text
          : "blob" in content && typeof content.blob === "string"
            ? Buffer.from(content.blob, "base64").toString("utf8")
            : ""
      return {
        resourceUri,
        html,
        mimeType: content.mimeType ?? "",
        ...uiMetaOf(content._meta),
      }
    } catch (err) {
      const { status, error } = classifyMcpError(err)
      return {
        error,
        status,
        ...(status === "auth_required" && index.source === "imported" ? { authRequired: authRequiredHint(server) } : {}),
      }
    }
  }

  async callTool(input: {
    sessionId: string
    server: string
    tool: string
    args?: Record<string, unknown>
    originToolCallId: string
    /** Who makes the call. `sessionId` only names whose servers are meant. */
    context?: ProxyCallContext
    /** The session a call from a phone was linked to, when it was. */
    linkedSessionId?: string
    /** The session the request's token names, when it is not `context`'s. */
    credentialSessionId?: string
  }): Promise<CallToolResult> {
    const { sessionId, server, tool, originToolCallId, context } = input
    const refused = (reason: string): CallToolResult => errorResult(`mcp_app_tool_call "${server}".${tool}: ${reason}`)
    // A phone has no session of its own, so `sessionId` cannot be its to choose.
    if (context?.ownerOpening !== undefined && input.linkedSessionId !== sessionId) {
      return refused("a call from a phone may only use the servers of the session it was linked to")
    }
    // Everything is decided before anything is connected or sent.
    const target = await this.resolve(sessionId, server)
    let headers: Record<string, string> | undefined
    let governed: Array<{ id: string; shape: string }> = []
    let decidedOn: Array<string | undefined> = []
    const statesOf = (imports: typeof governed): Promise<Array<string | undefined>> =>
      Promise.all(imports.map(g => this.deps.imports.importState(g.id, tool).catch(() => undefined)))
    if (target.resolved) {
      const { source, config, importId } = target.resolved
      const callers = [context?.callerSessionId, input.credentialSessionId].filter(id => id !== undefined)
      const mount = daemonMountOf(config, this.deps.daemonMcpUrl)
      if (mount && callers.some(caller => mount.identity !== caller)) {
        return refused("this server is this daemon under another identity than the calling session's; nothing was sent.")
      }
      governed = await this.importsFor(server, target.resolved)
      // The decision reads the connection this host is about to use (`resolved.config`), never an import the alias
      // happens to name — and an unknown one is given as unknown, so it never falls back to that import's identity.
      const onConnection = { identity: source === "imported" ? target.resolved.serverIdentity : serverIdentity(config) }
      // The lists first, so no approval is asked for a call another import's list refuses.
      const listed = await Promise.all(governed.map(async g => (await this.deps.imports.importFilter(g.id))(tool)))
      const refusing = governed.filter((_g, i) => !listed[i])
      decidedOn = await statesOf(governed)
      for (const { id, shape } of refusing.length > 0 ? refusing : governed) {
        const verdict = await this.deps.imports
          .authorizeImport(id, tool, input.args ?? {}, context, shape, onConnection)
          .catch((err: unknown) => ({ allow: false as const, reason: errorMessage(err) }))
        if (!verdict.allow) return refused(verdict.reason)
        if (source === "imported" && id === importId) headers = verdict.headers
      }
    }
    // The same resolution as the one just decided on, never a second one.
    const { index, client } = await this.connect(sessionId, server, target)
    if (index.status !== "ok" || !client) {
      return errorResult(
        `mcp_app_tool_call: server "${server}" is ${index.status}` +
          (index.error ? `: ${index.error}` : "") +
          (index.authRequired ? `. ${index.authRequired.action}` : "")
      )
    }
    const exists = index.allToolNames.includes(tool)
    const appVisible = exists && !index.notAppVisibleTools.includes(tool)
    const allowed =
      appVisible || (await this.isOriginTool(sessionId, originToolCallId, server, tool))
    if (!allowed) {
      return errorResult(
        exists
          ? `mcp_app_tool_call: tool "${tool}" is not callable from an app UI on server "${server}" ` +
              `(its _meta.ui.visibility excludes "app"; allowed: app-visible tools, or the tool ` +
              `whose card hosts the app)`
          : `mcp_app_tool_call: tool "${tool}" does not exist on server "${server}"`
      )
    }
    if (governed.length > 0 && context?.ownerOpening !== undefined) {
      const hint = (await client.listTools()).find(t => t.name === tool)?._meta?.["x-client-resolve"]
      const phoneRefusal = phoneResolveRefusal(tool, hint, context)
      if (phoneRefusal) return refused(phoneRefusal)
    }
    // Each import was read again after its own yes only: read them all once more, connected, before sending.
    if (target.resolved && governed.length > 0) {
      const present = await this.importsFor(server, target.resolved).catch(() => undefined)
      const states = await statesOf(governed)
      if (
        !present ||
        present.some(p => !governed.some(g => g.id === p.id)) ||
        states.some((state, i) => state === undefined || state !== decidedOn[i])
      ) {
        return refused("an import of this server changed while the call was being decided; nothing was sent.")
      }
    }
    const startedAt = this.now()
    let result: CallToolResult
    try {
      result = await asAppCall(() => client.callTool(tool, input.args ?? {}, headers))
    } catch (err) {
      result = errorResult(`mcp_app_tool_call "${server}".${tool}: ${describeMcpFailure(err).message}`)
    }
    this.deps.recordToolCall?.(sessionId, {
      server,
      tool,
      originToolCallId,
      isError: result.isError === true,
      durationMs: this.now() - startedAt,
    })
    return result
  }

  /** Resolve a server without connecting to it, with the per-(session,
   *  alias) caches: a failure and a resolution are both remembered for `ttl`
   *  (so the config files aren't re-read per call). An import's resolution is
   *  not: it must be the entry each call is decided against. */
  private async resolve(
    sessionId: string,
    server: string
  ): Promise<{ resolved: ResolvedMcpServer; failed?: undefined } | { resolved?: undefined; failed: McpAppUiIndex }> {
    const key = `${sessionId}\u0000${server}`
    const now = this.now()
    const neg = this.negative.get(key)
    if (neg && now - neg.at < this.ttl) return { failed: neg.value }
    this.negative.delete(key)

    let resolved: ResolvedMcpServer | null | undefined
    const cached = this.resolved.get(key)
    if (cached && now - cached.at < this.ttl) {
      resolved = cached.value
    } else {
      try {
        resolved = await this.deps.resolve(sessionId, server)
      } catch (err) {
        return { failed: this.fail(key, server, "unresolved", `resolving "${server}" failed: ${errorMessage(err)}`) }
      }
      if (resolved && resolved.source !== "imported") this.resolved.set(key, { at: now, value: resolved })
    }
    if (resolved === undefined) return { failed: this.fail(key, server, "unresolved", `unknown session "${sessionId}"`) }
    if (resolved === null) {
      return { failed: this.fail(key, server, "unresolved", `no MCP server named "${server}" in this session's scope`) }
    }
    return { resolved }
  }

  /** The imports that decide a resolved server: its own, and every other one that is the same server. A mount
   *  of this daemon by its address (gateway or imported passthrough) is decided by the daemon itself. */
  private async importsFor(server: string, resolved: ResolvedMcpServer): Promise<Array<{ id: string; shape: string }>> {
    const { source, config } = resolved
    // Only an address says a mount is this daemon's: whatever a command's arguments say, it stays governed.
    if (source !== "imported" && config.type !== "stdio" && daemonMountOf(config, this.deps.daemonMcpUrl)) return []
    const found = await this.deps.imports.governingImports(server, resolved.config)
    const own = resolved.importId
    if (own === undefined) return found
    // Its own import is held to the entry this connection was built from.
    return [{ id: own, shape: resolved.importShape ?? "" }, ...found.filter(g => g.id !== own)]
  }

  private fail(
    key: string,
    server: string,
    status: Exclude<McpAppServerStatus, "ok">,
    error: string,
    source?: McpServerConfigSource
  ): McpAppUiIndex {
    const index: McpAppUiIndex = {
      server,
      status,
      tools: [],
      appOnlyTools: [],
      allToolNames: [],
      notAppVisibleTools: [],
      error,
      ...(source ? { source } : {}),
      ...(status === "auth_required" && source === "imported" ? { authRequired: authRequiredHint(server) } : {}),
    }
    this.negative.set(key, { at: this.now(), value: index })
    this.resolved.delete(key)
    return index
  }

  /** Resolve + connect. An ok index is always the pooled client's own cache,
   *  narrowed for an import to what its `allowTools` lets through now. */
  private async connect(
    sessionId: string,
    server: string,
    target?: Awaited<ReturnType<McpAppsHostService["resolve"]>>
  ): Promise<{ index: McpAppUiIndex; client?: PooledMcpClient }> {
    const { resolved, failed } = target ?? (await this.resolve(sessionId, server))
    if (!resolved) return { index: failed }
    const client = this.deps.pool.get(resolved.config, `server "${server}"`)
    try {
      const ui = await client.uiIndex()
      const ids = await this.importsFor(server, resolved)
      const filters = await Promise.all(ids.map(g => this.deps.imports.importFilter(g.id)))
      const shown = (name: string): boolean => filters.every(filter => filter(name))
      return {
        index: {
          server,
          status: "ok",
          tools: ui.tools.filter(t => shown(t.name)).map(t => ({ ...t })),
          appOnlyTools: [...ui.appOnlyTools].filter(shown),
          allToolNames: [...ui.allToolNames].filter(shown),
          notAppVisibleTools: [...ui.notAppVisibleTools].filter(shown),
          source: resolved.source,
        },
        client,
      }
    } catch (err) {
      const { status, error } = classifyMcpError(err)
      return { index: this.fail(`${sessionId}\u0000${server}`, server, status, error, resolved.source) }
    }
  }

  private async isOriginTool(
    sessionId: string,
    originToolCallId: string,
    server: string,
    tool: string
  ): Promise<boolean> {
    if (!this.deps.lookupToolCallName) return false
    const name = await this.deps.lookupToolCallName(sessionId, originToolCallId).catch(() => undefined)
    if (!name) return false
    return (
      name === tool ||
      name === `mcp__${server}__${tool}` ||
      name === `mcp.${server}.${tool}`
    )
  }
}

/** Whether `config` is this daemon, by its `/mcp` URL or through its stdio bridge, and the session identity it carries. */
function daemonMountOf(
  config: ResolvedMcpServer["config"],
  daemonMcpUrl: string | undefined
): { kind: "gateway" | "imported"; identity?: string } | undefined {
  if (config.type === "stdio") return config.args?.includes("mcp-bridge") ? { kind: "gateway" } : undefined
  const url = config.url
  if (url === undefined || daemonMcpUrl === undefined) return undefined
  const kind = targetsDaemonGateway(url, daemonMcpUrl) ? "gateway" : targetsDaemonImportedPassthrough(url, daemonMcpUrl) ? "imported" : undefined
  if (!kind) return undefined
  // The claim the daemon itself reads first: the query, else the path form.
  const identity = new URL(url).searchParams.get("callerSessionId") || callerSessionIdFromMcpPath(url)
  return { kind, ...(identity !== undefined ? { identity } : {}) }
}

/** Map a connect / list / read failure onto the contract's statuses. */
export function classifyMcpError(err: unknown): {
  status: "unreachable" | "auth_required" | "refused"
  error: string
} {
  const failure = describeMcpFailure(err)
  if (failure.verdict === "auth_required") return { status: "auth_required", error: failure.message }
  if (failure.verdict === "refused") return { status: "refused", error: failure.message }
  return { status: "unreachable", error: failure.message }
}

function uiMetaOf(meta: unknown): Pick<McpAppUi, "csp" | "permissions" | "prefersBorder" | "domain"> {
  if (!isRecord(meta) || !isRecord(meta.ui)) return {}
  const ui = meta.ui
  const csp = cspOf(ui.csp)
  return {
    ...(csp ? { csp } : {}),
    ...(isRecord(ui.permissions) ? { permissions: ui.permissions } : {}),
    ...(typeof ui.prefersBorder === "boolean" ? { prefersBorder: ui.prefersBorder } : {}),
    ...(typeof ui.domain === "string" ? { domain: ui.domain } : {}),
  }
}

const CSP_DOMAIN_KEYS = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const

/** Narrow a server's `_meta.ui.csp`: each domain list is kept only when it
 *  is an array, and only its string elements survive — a server sending
 *  `connectDomains: "https://x"` must not reach the host's CSP builder,
 *  which maps over these as arrays. Undefined when no list survives. */
function cspOf(raw: unknown): McpAppUiCsp | undefined {
  if (!isRecord(raw)) return undefined
  const csp: McpAppUiCsp = {}
  for (const key of CSP_DOMAIN_KEYS) {
    const value = raw[key]
    if (Array.isArray(value)) {
      csp[key] = value.filter((d): d is string => typeof d === "string")
    }
  }
  return Object.keys(csp).length > 0 ? csp : undefined
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] }
}
