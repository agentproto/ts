/** MCP mount shaping for a spawn (extracted from session-spawn.ts, behaviour unchanged). */

import type { AcpMcpServer } from "@agentproto/acp"
import { CALLER_SESSION_ID_HEADER } from "../../sessions/contract.js"
import { type ImportedMcpsConfig } from "../../mcp/imports.js"
import { resolveRole, composeRoleContext, DELEGATION_TOOL_NAMES } from "../../orchestration/role.js"
import type { DelegationReach } from "../../orchestration/role.js"
import { join } from "node:path"
import { getMcpCredentialDeps } from "../../mcp/credential-deps.js"
import { matchesAnyToolPattern } from "../../tools/tool-name-pattern.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { sessionTokenDeliverySafe, sessionTokensMinted, type SessionTokenMode } from "../../config/identity-defaults.js"
import type { SpawnAgentSessionInput } from "../session-spawn.js"

/**
 * What of the delegation surface a spawn's FINAL `mcpServers` actually
 * carries — the input to `resolveRole`'s default and `composeRoleContext`
 * (see `DelegationReach` in role.ts), so a session is never told to
 * delegate through a tool it doesn't have. Pure.
 *
 *  - An entry on the daemon's own `/mcp` (exact `daemonMcpUrl` match, or
 *    named `agentproto` — how a caller-supplied/stdio mount of the daemon
 *    is spelled) reaches `agent_start` unless its `denyTools` strips it;
 *    it's deferred per its own `?deferred=1|0`, else per the gateway's
 *    boot-time default (`gatewayDeferred`).
 *  - Orchestrator scope entries (`/mcp/orchestrator?scope=…`) are judged by
 *    `orchestratorDelegates` — the scope's own tool set, which the URL
 *    doesn't carry (the report-only `message_parent` scope never delegates).
 *    That sub-gateway is always eager.
 */
export function delegationReachFor(
  mcpServers: readonly AcpMcpServer[] | undefined,
  opts: { daemonMcpUrl?: string; gatewayDeferred?: boolean; orchestratorDelegates?: boolean },
): DelegationReach {
  if (opts.orchestratorDelegates) return { reachable: true, deferred: false }
  for (const entry of mcpServers ?? []) {
    const ref = typeof entry.ref === "string" ? entry.ref : ""
    if (ref.includes("/mcp/orchestrator")) continue
    const targetsDaemon =
      (opts.daemonMcpUrl !== undefined && targetsDaemonGateway(ref, opts.daemonMcpUrl)) ||
      entry.name === "agentproto"
    if (!targetsDaemon) continue
    const query = new URLSearchParams(ref.includes("?") ? ref.slice(ref.indexOf("?") + 1) : "")
    const denied = (query.get("denyTools") ?? "").split(",").map(s => s.trim())
    if (denied.includes("agent_start")) continue
    const deferredParam = query.get("deferred")
    const deferred =
      deferredParam === "1" ? true : deferredParam === "0" ? false : opts.gatewayDeferred === true
    return { reachable: true, deferred }
  }
  return { reachable: false }
}

/**
 * Should this spawn get the daemon's own `/mcp` gateway mounted by default
 * (caller supplied no `mcpServers`)? Pure -- the injection site and its
 * tests share one decision.
 *
 * On-host (sandbox === undefined): always true for every adapter. The
 * mount carries the per-session `callerSessionId` that ambient MCP config
 * can never provide, and makes `agent_start` visible to
 * `delegationReachFor` so `resolveRole` does not downgrade to executor at
 * depth 0. Without it, any adapter whose ambient config lacks the daemon
 * mount silently loses delegation reach.
 *
 * Sandbox (sandbox !== undefined): false for every adapter except hermes.
 * A sandbox box cannot reach this daemon's loopback gateway. Hermes is
 * the exception -- its box runs its own daemon that re-resolves the spawn
 * on its side, so the mount is harmless and preserves historical behaviour.
 */
export function shouldInjectDaemonSelfMount(
  adapter: string,
  sandbox: unknown,
): boolean {
  if (sandbox !== undefined && adapter !== "hermes") return false
  return true
}

/**
 * Build the daemon's own scoped `/mcp` self-mount entry — the same ref shape
 * the hermes/claude-code default injection below builds (a `denyTools` query
 * for a delegation-denied role, an optional `?deferred=` override, and a
 * `callerSessionId` stamp for identity/auto-parent attribution). Pure —
 * shared by that default injection, a bundle's `includeDaemon` (PLAN D phase
 * 1), and an explicit `agent_start.daemonMount: true` opt-in, so the URL
 * logic lives in exactly one place.
 */
/**
 * Encode the caller session id into the daemon MCP gateway path
 * (`/mcp/caller/<sessionId>`). A path segment survives clients that rebuild
 * the mount URL and drop the query string (the identity then remains in the
 * endpoint itself). The query and header carriers are still added by callers.
 */
export function daemonMcpUrlWithCallerPath(daemonMcpUrl: string, callerSessionId: string): string {
  try {
    const u = new URL(daemonMcpUrl)
    const base = u.pathname.replace(/\/+$/, "")
    u.pathname = `${base}/caller/${encodeURIComponent(callerSessionId)}`
    return u.toString()
  } catch {
    const qIdx = daemonMcpUrl.indexOf("?")
    const head = qIdx === -1 ? daemonMcpUrl : daemonMcpUrl.slice(0, qIdx)
    const tail = qIdx === -1 ? "" : daemonMcpUrl.slice(qIdx)
    return `${head.replace(/\/+$/, "")}/caller/${encodeURIComponent(callerSessionId)}${tail}`
  }
}


/** Inject `/caller/<id>` into a daemon /mcp gateway ref's path (idempotent).
 *  Only touches a plain daemon MCP gateway path (not /mcp/orchestrator or
 *  /mcp/imported/*). */
export function injectCallerPathIntoRef(ref: string, callerSessionId: string): string {
  try {
    const u = new URL(ref)
    const base = u.pathname.replace(/\/+$/, "")
    const suffix = `/caller/${encodeURIComponent(callerSessionId)}`
    if (base.endsWith(suffix)) return ref
    // Never touch orchestrator/imported sub-routes.
    if (base.includes("/mcp/orchestrator") || base.includes("/mcp/imported/")) return ref
    u.pathname = `${base}${suffix}`
    return u.toString()
  } catch {
    return ref
  }
}

export function buildDaemonSelfMountEntry(
  daemonMcpUrl: string,
  opts: {
    delegationDenied: boolean
    deferredToolsOverride?: boolean
    callerSessionId: string
    /** `?allowTools=` scope (see `SpawnAgentSessionInput.allowTools`);
     *  forces deferred loading off. An EMPTY list writes `allowTools=`, which admits nothing. */
    allowTools?: readonly string[]
    /** Raw session token (`session-credentials.ts`), sent as
     *  `SESSION_TOKEN_HEADER`. Only ever set on the ADAPTER's copy of the
     *  mounts, never on one that reaches a descriptor. */
    sessionToken?: string
    /** Named MCP surface profile (`tool-profiles.ts`) for this mount, e.g.
     *  `antigravity` on a harness that prunes a large `tools/list`. */
    toolProfile?: string
  },
): AcpMcpServer {
  // Carry the identity in the path so it survives URL normalization that
  // drops the query string; query + header below remain as redundant carriers.
  const base = daemonMcpUrlWithCallerPath(daemonMcpUrl, opts.callerSessionId)
  let ref = opts.delegationDenied
    ? `${base}${base.includes("?") ? "&" : "?"}denyTools=${DELEGATION_TOOL_NAMES.join(",")}`
    : base
  if (opts.allowTools !== undefined) {
    ref += `${ref.includes("?") ? "&" : "?"}allowTools=${encodeURIComponent(opts.allowTools.join(","))}&deferred=0`
  } else if (opts.deferredToolsOverride !== undefined) {
    ref += `${ref.includes("?") ? "&" : "?"}deferred=${opts.deferredToolsOverride ? "1" : "0"}`
  }
  if (opts.toolProfile !== undefined) {
    ref += `${ref.includes("?") ? "&" : "?"}profile=${encodeURIComponent(opts.toolProfile)}`
  }
  ref += `${ref.includes("?") ? "&" : "?"}callerSessionId=${encodeURIComponent(opts.callerSessionId)}`
  // The identity travels THREE ways: the path above (survives query-string
  // stripping), the query above (historical carrier, read by trust checks),
  // and a dedicated header (survives URL rebuilds that keep headers). A
  // client that drops any one of them still identifies its caller. See
  // `CALLER_SESSION_ID_HEADER`.
  return {
    name: "agentproto",
    transport: "http",
    ref,
    headers: {
      [CALLER_SESSION_ID_HEADER]: opts.callerSessionId,
      ...(opts.sessionToken ? { [SESSION_TOKEN_HEADER]: opts.sessionToken } : {}),
    },
  }
}

/** Does `ref` point at THIS daemon's own `/mcp` gateway?
 *
 *  The historical check was an exact string comparison against
 *  `daemonMcpUrl` (plus a `?`-prefixed variant). That is too strict for the
 *  mounts that actually show up in the field: an ambient mount (a project
 *  `.mcp.json`, an operator's global MCP config, a config a supervisor
 *  passed down) spells the SAME endpoint differently: `localhost` instead
 *  of `127.0.0.1`, a trailing slash, a `?host=…` query, and every one of
 *  those spellings FAILED the exact match, so the entry was never
 *  identity-stamped: the session reached the daemon anonymously and lost
 *  its lineage. The comparison is therefore by origin (host:port) and path,
 *  which is the same endpoint however it is spelled.
 *
 *  Deliberately NOT a match: a different port/host (another daemon), a
 *  deeper path (the scoped `/mcp/orchestrator` sub-gateway, which attributes
 *  through its own scope token), and a non-http transport.
 */
export function targetsDaemonGateway(ref: string, daemonMcpUrl: string): boolean {
  if (ref === daemonMcpUrl) return true
  let target: URL
  let daemon: URL
  try {
    target = new URL(ref)
    daemon = new URL(daemonMcpUrl)
  } catch {
    return false
  }
  if (!sameDaemonOrigin(target, daemon)) return false
  const targetPath = target.pathname.replace(/\/+$/, "")
  const daemonPath = daemon.pathname.replace(/\/+$/, "")
  // Exact match, or the path-carried caller identity form
  // (`/mcp/caller/<sessionId>`), which keeps identity in the URL path for
  // clients that drop query strings.
  return targetPath === daemonPath || targetPath.startsWith(`${daemonPath}/caller/`)
}

/** Is `ref` on the daemon's imported-MCP passthrough (`<daemon /mcp>/imported/<id>`)?
 *  Same origin matching as {@link targetsDaemonGateway}, but a deeper path:
 *  the passthrough is the route a capability bundle mounts into another
 *  harness, and it reads the caller session exactly like `/mcp` does. */
export function targetsDaemonImportedPassthrough(
  ref: string,
  daemonMcpUrl: string,
): boolean {
  let target: URL
  let daemon: URL
  try {
    target = new URL(ref)
    daemon = new URL(daemonMcpUrl)
  } catch {
    return false
  }
  if (!sameDaemonOrigin(target, daemon)) return false
  const daemonPath = daemon.pathname.replace(/\/+$/, "")
  const importedPrefix = `${daemonPath}/imported/`
  return target.pathname.replace(/\/+$/, "").startsWith(importedPrefix)
}

/** The daemon is loopback-bound, so a different SPELLING of the same
 *  loopback host (`localhost` vs `127.0.0.1` vs `::1`) is the same endpoint,
 *  not a different one. A non-loopback host must match exactly. */
export function sameDaemonOrigin(target: URL, daemon: URL): boolean {
  if (target.protocol !== daemon.protocol) return false
  if (target.host !== daemon.host) {
    if (!isLoopbackHost(target.hostname) || !isLoopbackHost(daemon.hostname)) return false
  }
  return effectivePort(target) === effectivePort(daemon)
}

/** The port a URL actually talks to (empty ⇒ the protocol's default). */
export function effectivePort(url: URL): string {
  if (url.port) return url.port
  return url.protocol === "https:" ? "443" : "80"
}

/** Is this hostname a loopback name? (`localhost`, `127.0.0.1`, `::1`, …) */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "")
  if (host === "localhost" || host === "::1") return true
  return /^127(?:\.\d{1,3}){3}$/.test(host)
}

/**
 * Ensure every `mcpServers` entry that targets THIS daemon's own `/mcp`
 * endpoint carries `callerSessionId=<callerSessionId>`, so any spawn made
 * back through it attributes to the right session (→ auto-parent, see
 * spawn-attach.ts) — regardless of adapter, and regardless of whether the
 * entry was default-injected (`buildDaemonSelfMountEntry`, already stamped
 * and skipped as idempotent) or supplied by the caller (e.g. a claude-code
 * supervisor explicitly pointed at the daemon, or a restarted session's
 * carried-forward `mcpServers`). Grants NO new capability — it only
 * identity-stamps daemon access the session already has, which is why it's
 * safe to apply uniformly. The scoped orchestrator entry
 * (`/mcp/orchestrator?scope=…`) attributes via its own token and sits on a
 * deeper path than `daemonMcpUrl`, so the exact-path match here leaves it
 * untouched. An entry that already carries a `callerSessionId` (a caller's
 * explicit pin, or one left over from a prior stamp) is respected and never
 * overwritten — strip a stale stamp first (see `stripOwnCallerStamp`,
 * session-continue-fresh.ts) when the caller wants it replaced.
 *
 * Shared by the fresh-spawn path (`spawnAgentSession`, below) and the
 * restart path (`restartAgentSession`, session-restart-core.ts) — one place
 * for the exact-path matching logic.
 */
export function stampDaemonCallerSessionId(
  mcpServers: readonly AcpMcpServer[] | undefined,
  opts: {
    daemonMcpUrl: string
    callerSessionId: string
    /** Raw session token to add as `SESSION_TOKEN_HEADER` (shadow mode).
     *  Pass it ONLY when stamping the adapter's copy of the mounts: the
     *  descriptor copy is persisted and served by read surfaces. Added only
     *  to an entry that speaks as `callerSessionId` (not a foreign pin), and
     *  an existing token header is never overwritten. */
    sessionToken?: string
  },
): AcpMcpServer[] | undefined {
  if (!mcpServers) return undefined
  return mcpServers.map(entry => {
    if (entry.transport !== "http" || typeof entry.ref !== "string") return entry
    if (targetsDaemonImportedPassthrough(entry.ref, opts.daemonMcpUrl)) {
      return stampImportedPassthrough(
        entry as AcpMcpServer & { ref: string },
        opts.callerSessionId,
      )
    }
    if (!targetsDaemonGateway(entry.ref, opts.daemonMcpUrl)) return entry
    // An entry that already carries a caller identity (an explicit pin, or
    // one left over from a prior stamp) is respected and never overwritten.
    let next = entry
    const query = queryCallerSessionId(entry.ref)
    const header = headerValue(entry.headers, CALLER_SESSION_ID_HEADER)
    const pathId = pathCallerSessionId(entry.ref)
    const hasAnyIdentity = query !== null || header !== undefined || pathId !== null
    const conflicts =
      (query !== null && query !== opts.callerSessionId) ||
      (header !== undefined && header !== opts.callerSessionId) ||
      (pathId !== null && pathId !== opts.callerSessionId)
    if (!hasAnyIdentity) {
      // No identity at all — stamp query + path + header.
      const refWithPath = injectCallerPathIntoRef(entry.ref, opts.callerSessionId)
      const sep = refWithPath.includes("?") ? "&" : "?"
      next = {
        ...entry,
        ref: `${refWithPath}${sep}callerSessionId=${encodeURIComponent(opts.callerSessionId)}`,
        headers: {
          ...entry.headers,
          [CALLER_SESSION_ID_HEADER]: opts.callerSessionId,
        },
      }
    } else if (!conflicts) {
      // Identity already names this caller but may lack a carrier (e.g. an
      // older mount stamped with only query+header, or a path-only mount).
      // Fill missing carriers so the identity survives clients that drop the
      // query string or do not forward custom headers.
      let ref = next.ref ?? ""
      const refWithPath = injectCallerPathIntoRef(ref, opts.callerSessionId)
      if (refWithPath !== ref) ref = refWithPath
      if (queryCallerSessionId(ref) === null) {
        const sep = ref.includes("?") ? "&" : "?"
        ref = `${ref}${sep}callerSessionId=${encodeURIComponent(opts.callerSessionId)}`
      }
      if (ref !== next.ref) next = { ...next, ref }
      if (!hasHeader(next.headers, CALLER_SESSION_ID_HEADER)) {
        next = { ...next, headers: { ...next.headers, [CALLER_SESSION_ID_HEADER]: opts.callerSessionId } }
      }
    }
    if (
      opts.sessionToken &&
      !hasHeader(next.headers, SESSION_TOKEN_HEADER) &&
      speaksAs(next, opts.callerSessionId)
    ) {
      next = { ...next, headers: { ...next.headers, [SESSION_TOKEN_HEADER]: opts.sessionToken } }
    }
    return next
  })
}

/**
 * Identity-stamp an imported-passthrough mount. The mount carries no
 * capability the id does not already grant, so the only question is whether
 * it names a DIFFERENT session: an explicit foreign pin (query or header) is
 * respected and left exactly as it is. Otherwise the missing carriers are
 * filled in, so a mount produced by `mountImports` (query already present)
 * also gains the header that survives a client rebuilding the URL. The
 * session token is deliberately never added here: the passthrough route does
 * not evaluate proof, so a token on it would only leak into the adapter's
 * config for no gate.
 */
export function stampImportedPassthrough(
  entry: AcpMcpServer & { ref: string },
  callerSessionId: string,
): AcpMcpServer {
  const query = queryCallerSessionId(entry.ref)
  const header = headerValue(entry.headers, CALLER_SESSION_ID_HEADER)
  if (
    (query !== null && query !== callerSessionId) ||
    (header !== undefined && header !== callerSessionId)
  ) {
    return entry
  }
  let next = entry
  if (query === null) {
    const sep = entry.ref.includes("?") ? "&" : "?"
    next = {
      ...next,
      ref: `${entry.ref}${sep}callerSessionId=${encodeURIComponent(callerSessionId)}`,
    }
  }
  if (header === undefined) {
    next = {
      ...next,
      headers: { ...next.headers, [CALLER_SESSION_ID_HEADER]: callerSessionId },
    }
  }
  return next
}

/** The `callerSessionId` query value of a ref, or null when absent or the
 *  ref is not a parseable URL. */
export function queryCallerSessionId(ref: string): string | null {
  try {
    return new URL(ref).searchParams.get("callerSessionId")
  } catch {
    return null
  }
}

/** The `callerSessionId` carried in the `/.../caller/<id>` path form, or null. */
export function pathCallerSessionId(ref: string): string | null {
  try {
    const url = new URL(ref)
    const m = url.pathname.match(/\/caller\/([^/]+)$/)
    if (!m) return null
    const decoded = decodeURIComponent(m[1]!)
    return /^[A-Za-z0-9._:-]{1,128}$/.test(decoded) ? decoded : null
  } catch {
    return null
  }
}

/** Parse the caller session id carried in a `/.../caller/<id>` request path.
 *  Returns undefined when the path is not that form or the id is invalid. */
export function callerSessionIdFromMcpPath(urlOrPath: string): string | undefined {
  const raw = (urlOrPath.split("?")[0] ?? "").replace(/\/+$/, "")
  let path = raw
  if (!raw.startsWith("/")) {
    try { path = new URL(raw).pathname.replace(/\/+$/, "") } catch { path = raw }
  }
  const marker = "/caller/"
  const idx = path.lastIndexOf(marker)
  if (idx < 0) return undefined
  let decoded: string
  try { decoded = decodeURIComponent(path.slice(idx + marker.length)) } catch { return undefined }
  return /^[A-Za-z0-9._:-]{1,128}$/.test(decoded) ? decoded : undefined
}
/** The value of header `name`, matched case-insensitively. */
export function headerValue(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined
  const key = Object.keys(headers).find(k => k.toLowerCase() === name)
  return key === undefined ? undefined : headers[key]
}

/** Does this mount already carry header `name`? Header names are
 *  case-insensitive on the wire, so the comparison is too. */
export function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  if (!headers) return false
  return Object.keys(headers).some(k => k.toLowerCase() === name)
}

/** Does every caller identity this mount carries (query, path and header) name
 *  `sessionId`? A mount pinned to another session must not carry this
 *  session's token. */
export function speaksAs(entry: AcpMcpServer, sessionId: string): boolean {
  let query: string | null = null
  try {
    query = new URL(entry.ref ?? "").searchParams.get("callerSessionId")
  } catch {
    return false
  }
  if (query !== null && query !== sessionId) return false
  const pathId = pathCallerSessionId(entry.ref ?? "")
  if (pathId !== null && pathId !== sessionId) return false
  for (const [k, v] of Object.entries(entry.headers ?? {})) {
    if (k.toLowerCase() === CALLER_SESSION_ID_HEADER && v !== sessionId) return false
  }
  return true
}

/** A copy of `mcpServers` without any `SESSION_TOKEN_HEADER`: the form that
 *  may reach a descriptor (persisted, served by read surfaces). */
export function stripSessionTokenHeaders(
  mcpServers: readonly AcpMcpServer[] | undefined,
): AcpMcpServer[] | undefined {
  if (!mcpServers) return undefined
  return mcpServers.map(entry => {
    if (!hasHeader(entry.headers, SESSION_TOKEN_HEADER)) return entry
    const kept = Object.entries(entry.headers ?? {}).filter(([k]) => k.toLowerCase() !== SESSION_TOKEN_HEADER)
    const { headers: _drop, ...rest } = entry
    return kept.length > 0 ? { ...rest, headers: Object.fromEntries(kept) } : rest
  })
}

/**
 * The ADAPTER's copy of a session's mounts: `mcpServers` (the descriptor
 * copy, already caller-stamped) plus a freshly minted session token on the
 * daemon self-mount, when `defaults.identity.sessionTokens` mints (`"shadow"`
 * or `"enforce"`)
 * and the adapter receives its mounts in memory (`sessionTokenDeliverySafe`).
 * Returns the input unchanged otherwise. Shared by the spawn, restart and
 * lazy-resume paths, each of which mints a NEW token rather than reading one
 * back from a descriptor (there is none there to read).
 */
export function withSessionToken(
  mcpServers: AcpMcpServer[] | undefined,
  opts: {
    mode: SessionTokenMode
    adapter: string | undefined
    sandbox?: unknown
    daemonMcpUrl: string | undefined
    sessionId: string
    mint?: (sessionId: string) => string
  },
): AcpMcpServer[] | undefined {
  if (!mcpServers || !sessionTokensMinted(opts.mode) || !opts.daemonMcpUrl) return mcpServers
  if (!sessionTokenDeliverySafe(opts.adapter, opts.sandbox)) return mcpServers
  const daemonMcpUrl = opts.daemonMcpUrl
  const target = mcpServers.some(
    e =>
      e.transport === "http" &&
      typeof e.ref === "string" &&
      targetsDaemonGateway(e.ref, daemonMcpUrl) &&
      !hasHeader(e.headers, SESSION_TOKEN_HEADER) &&
      speaksAs(e, opts.sessionId),
  )
  if (!target) return mcpServers
  return stampDaemonCallerSessionId(mcpServers, {
    daemonMcpUrl,
    callerSessionId: opts.sessionId,
    sessionToken: (opts.mint ?? mintSessionToken)(opts.sessionId),
  })
}

/** Slugify an imported-MCP alias into a valid `mcpServers[].name` — lowercase,
 *  non-alphanumerics collapsed to a single hyphen, trimmed. Falls back to the
 *  import id when the alias slugifies to nothing (e.g. an alias made only of
 *  symbols). Used by the bundle `mcpImports` expansion below. */
export function slugifyMcpImportName(alias: string, fallbackId: string): string {
  const slug = alias
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug || fallbackId
}

export interface MountImportsContext {
  /** Bundle id — only used to label warnings. */
  bundleId: string
  /** Daemon `/mcp` base URL. Undefined (sandbox spawn / no URL configured)
   *  ⇒ nothing is mounted; the caller reports that skip once. */
  mcpMountUrl: string | undefined
  /** Id of the session being spawned, baked in as `callerSessionId`. */
  sessionId: string
  imported: ImportedMcpsConfig
  /** `mcpServers` already on the spawn — an entry with the same name wins. */
  existing: readonly AcpMcpServer[]
  /** The bundle's per-import tool filters (keyed by import id). Baked into
   *  the mount ref as `allowTools` / `denyTools`; the imported-MCP mount
   *  enforces them (deny wins). */
  toolFilters?: Record<string, { allow?: string[]; deny?: string[] }>
}

/**
 * Pure expansion of a bundle's `mcpImports` into native `http` mcpServers
 * entries pointing at the daemon's `/mcp/imported/<id>` passthrough.
 * `"*"` expands to every currently imported MCP. Rules (unchanged from the
 * former inline loop): a removed/unknown id is skipped with a warning; a
 * name collision with an existing (or earlier-mounted) entry keeps the
 * existing one and warns; no `mcpMountUrl` mounts nothing. For claude-code
 * the mount name is the slugified alias on purpose — a session-level entry
 * shadows an ambient same-named one at the SDK layer.
 */
export function mountImports(
  ids: readonly string[] | "*",
  ctx: MountImportsContext,
): { mounts: AcpMcpServer[]; warnings: string[] } {
  const mounts: AcpMcpServer[] = []
  const warnings: string[] = []
  if (!ctx.mcpMountUrl) return { mounts, warnings }
  const taken = new Set(ctx.existing.map(e => e.name))
  const wanted = ids === "*" ? ctx.imported.imports.map(e => e.id) : ids
  for (const importId of wanted) {
    const entry = ctx.imported.imports.find(e => e.id === importId)
    if (!entry) {
      warnings.push(
        `agent_start: bundle "${ctx.bundleId}" references removed MCP import "${importId}" — skipped.`,
      )
      continue
    }
    const name = slugifyMcpImportName(entry.alias, importId)
    if (taken.has(name)) {
      warnings.push(
        `agent_start: bundle "${ctx.bundleId}"'s import "${name}" collides with an ` +
          "existing mcpServers entry name — the existing one wins.",
      )
      continue
    }
    taken.add(name)
    const filter = ctx.toolFilters?.[importId]
    // An empty `allow: []` can only come from a hand-edited bundles.json (the
    // schema forbids it); treat it as "no allow filter" rather than "deny all".
    const ref =
      `${ctx.mcpMountUrl}/imported/${encodeURIComponent(importId)}` +
      `?callerSessionId=${encodeURIComponent(ctx.sessionId)}` +
      (filter?.allow?.length ? `&allowTools=${encodeURIComponent(filter.allow.join(","))}` : "") +
      (filter?.deny?.length ? `&denyTools=${encodeURIComponent(filter.deny.join(","))}` : "")
    mounts.push({ name, transport: "http", ref })
  }
  return { mounts, warnings }
}

/**
 * Why a manifest's imported-server tool filters cannot be mounted on this
 * spawn, or undefined when they can.
 */
export function importFiltersSkipReason(ctx: {
  cloudResolved: boolean
  sandbox: unknown
  daemonMcpUrl: string | undefined
}): string | undefined {
  if (ctx.cloudResolved) return "a managed cloud agent takes no MCP mounts."
  if (ctx.sandbox !== undefined) return "a sandbox spawn cannot reach this daemon's loopback /mcp."
  if (!ctx.daemonMcpUrl) return "the daemon has no /mcp URL configured."
  return undefined
}

export const csv = (v: string | null): string[] => (v ?? "").split(",").map(x => x.trim()).filter(Boolean)

/**
 * The mount ref of an import that is already mounted (by a bundle), narrowed by
 * a manifest filter: a tool must pass BOTH. Deny lists are unioned; allow lists
 * are intersected (a name or pattern of one that the other admits). Returns
 * `null` when the two allow lists provably admit nothing in common: nothing to
 * mount.
 *
 * Two wildcard patterns (`*_all` and `list_*`) cannot be intersected by name:
 * neither pattern matches the other as a string, yet `list_all` passes both.
 * The ref carries a single `allowTools` list, so it cannot hold both, and
 * filters are a security boundary: the result must never admit more than the
 * true intersection. When the naive intersection is empty and BOTH lists hold a
 * wildcard, the mount is therefore dropped (`null`, as for a provably empty
 * intersection) and `onWarn` is called with a message naming both lists. That
 * result can be NARROWER than the true intersection (here `list_all` would have
 * passed both). To keep such a tool, list exact tool names on at least one
 * side: an exact name is decidable against a pattern.
 */
export function narrowImportMountRef(
  ref: string,
  filter: { allowTools?: string[]; denyTools?: string[] },
  onWarn?: (message: string) => void,
): string | null {
  const q = ref.indexOf("?")
  const base = q === -1 ? ref : ref.slice(0, q)
  const params = new URLSearchParams(q === -1 ? "" : ref.slice(q + 1))
  const oldAllow = params.has("allowTools") ? csv(params.get("allowTools")) : undefined
  const deny = [...new Set([...csv(params.get("denyTools")), ...(filter.denyTools ?? [])])]
  let allow: string[] | undefined
  if (oldAllow !== undefined && filter.allowTools !== undefined) {
    const a = new Set(oldAllow)
    const b = new Set(filter.allowTools)
    allow = [
      ...new Set([
        ...oldAllow.filter(x => matchesAnyToolPattern(b, x)),
        ...filter.allowTools.filter(x => matchesAnyToolPattern(a, x)),
      ]),
    ]
    if (allow.length === 0) {
      const wild = (l: readonly string[]): boolean => l.some(x => x.includes("*"))
      if (!(wild(oldAllow) && wild(filter.allowTools))) return null
      onWarn?.(
        `allowTools of a bundle (${oldAllow.join(",")}) and of the agent manifest (${filter.allowTools.join(",")}) ` +
          "are both wildcard patterns that cannot be intersected by name; the mount is dropped (never widened). " +
          "List exact tool names on one side to keep the tools both admit.",
      )
      return null
    }
  } else {
    allow = oldAllow ?? filter.allowTools
  }
  params.delete("allowTools")
  params.delete("denyTools")
  if (allow !== undefined) params.set("allowTools", allow.join(","))
  if (deny.length) params.set("denyTools", deny.join(","))
  const qs = params.toString()
  return qs ? `${base}?${qs}` : base
}

/**
 * Mounts for the non-daemon servers an agent manifest filters (AIP-42 tool
 * items `{ kind: mcp, server, allow?, deny? }`). `server` names an imported MCP
 * by alias or id; the mount carries the filter as `allowTools` / `denyTools`,
 * which the imported-MCP mount enforces (deny wins), so the agent sees only the
 * tools its manifest admits. A server whose filter admits nothing (`allow: []`)
 * is not mounted at all. A name matching no import is skipped with a warning.
 *
 * An import already mounted in `existing` (for example by a bundle) is not
 * mounted twice: `narrowed` gives its new ref, the intersection of both filters
 * (a tool must pass both), or `null` to drop the mount when nothing is common.
 */
export function importMountsForToolFilters(
  servers: Readonly<Record<string, { allowTools?: string[]; denyTools?: string[] }>>,
  ctx: Omit<MountImportsContext, "bundleId" | "toolFilters">,
): { mounts: AcpMcpServer[]; narrowed: Record<string, string | null>; warnings: string[] } {
  const ids: string[] = []
  const toolFilters: Record<string, { allow?: string[]; deny?: string[] }> = {}
  const narrowed: Record<string, string | null> = {}
  const warnings: string[] = []
  for (const [server, f] of Object.entries(servers)) {
    if (server === "agentproto") continue
    const entry = ctx.imported.imports.find(e => e.alias === server || e.id === server)
    if (!entry) {
      warnings.push(`agent_start: manifest tool filter names MCP server "${server}", which is not imported - skipped.`)
      continue
    }
    const mountPath = `/imported/${encodeURIComponent(entry.id)}`
    const already = ctx.existing.find(
      e => e.transport === "http" && e.ref?.split(/[?#]/, 1)[0]?.endsWith(mountPath),
    )
    if (already?.ref !== undefined) {
      narrowed[already.name] = narrowImportMountRef(already.ref, f, m =>
        warnings.push(`agent_start: import "${entry.alias ?? entry.id}": ${m}`),
      )
      if (f.allowTools?.length === 0) narrowed[already.name] = null
      continue
    }
    if (f.allowTools?.length === 0) continue
    ids.push(entry.id)
    toolFilters[entry.id] = {
      ...(f.allowTools !== undefined ? { allow: f.allowTools } : {}),
      ...(f.denyTools !== undefined ? { deny: f.denyTools } : {}),
    }
  }
  const mounted = mountImports(ids, { ...ctx, bundleId: "agent manifest", toolFilters })
  return { mounts: mounted.mounts, narrowed, warnings: [...warnings, ...mounted.warnings] }
}

/**
 * Resolve brokered auth headers for any `mcpServers` entry that names a
 * `credentialRef`. The returned headers are merged ON TOP of the entry's
 * static `headers` (brokered wins on collision). Hook errors are non-fatal:
 * the entry is left unchanged and a warning is logged. Entries without a
 * `credentialRef` pass through untouched.
 */
export async function resolveMcpCredentialHeaders(
  mcpServers: AcpMcpServer[] | undefined,
): Promise<AcpMcpServer[] | undefined> {
  if (!mcpServers || mcpServers.length === 0) return mcpServers

  const { resolveMcpCredentialHeaders: resolve } = getMcpCredentialDeps()
  if (!resolve) return mcpServers

  return Promise.all(
    mcpServers.map(async (entry) => {
      const ref = entry.credentialRef
      if (!ref) return entry

      let brokered: Record<string, string> | undefined
      try {
        brokered = await resolve({ credentialRef: ref })
      } catch (err) {
        console.warn(
          `[agent_start] credentialRef resolution failed for "${entry.name}" ` +
            `(${ref}): ${err instanceof Error ? err.message : String(err)}`,
        )
        return entry
      }

      if (!brokered || Object.keys(brokered).length === 0) return entry

      return {
        ...entry,
        headers: { ...entry.headers, ...brokered },
      }
    }),
  )
}

/**
 * Rebuild `mcpServers` entries as the box daemon's own `agent_start` expects
 * them (`StartAgentArgs.mcpServers: McpServerMount[]`). A plain field-by-
 * field object literal (rather than forwarding `AcpMcpServer` values as-is)
 * because `McpServerMount` carries an index signature `AcpMcpServer` lacks —
 * and deliberately drops `credentialRef`: by the time a spawn reaches here,
 * `resolveMcpCredentialHeaders` has already resolved it into `headers` on
 * the HOST side, so the box would only re-attempt (and fail/warn on) a
 * broker it doesn't have.
 */
export function toMcpServerMounts(entries: readonly AcpMcpServer[]): Array<{
  name: string
  transport: "stdio" | "http" | "sse"
  ref?: string
  headers?: Record<string, string>
  args?: string[]
  env?: Record<string, string>
}> {
  return entries.map(e => ({
    name: e.name,
    transport: e.transport,
    ...(e.ref !== undefined ? { ref: e.ref } : {}),
    ...(e.headers !== undefined ? { headers: e.headers } : {}),
    ...(e.args !== undefined ? { args: e.args } : {}),
    ...(e.env !== undefined ? { env: e.env } : {}),
  }))
}
