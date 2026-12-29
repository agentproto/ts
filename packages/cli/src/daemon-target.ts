/**
 * One place that decides which daemon a CLI client talks to, and whether a
 * write may land in it.
 *
 * Port precedence mirrors `agentproto serve`:
 *   explicit --port > AGENTPROTO_DAEMON_PORT > config.json daemon.port > 18790.
 *
 * The port variable is `AGENTPROTO_DAEMON_PORT`, not `AGENTPROTO_PORT`: the
 * latter is the per-service port that worktree services receive, and a CLI
 * started inside such a service must not mistake it for the daemon's port.
 *
 * An explicit URL (`AGENTPROTO_DAEMON_URL`) wins over the port sources. A
 * target is explicit exactly when one of the inputs that decide it was given:
 * a flag, AGENTPROTO_DAEMON_PORT or AGENTPROTO_DAEMON_URL. A write is allowed
 * into a daemon serving another home only in that case.
 */
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { loadConfig } from "@agentproto/runtime/config"
import { agentprotoHomeFor } from "@agentproto/runtime/agentproto-home"

/** config.json's documented default daemon port. */
export const DEFAULT_DAEMON_PORT = 18790

/** A port the user named (flag or AGENTPROTO_DAEMON_PORT) that is not a valid port. The CLI prints its message without a stack. */
export class InvalidDaemonTargetError extends Error {
  override readonly name = "InvalidDaemonTargetError"
}

export type DaemonPortSource = "flag" | "env" | "config" | "default"
export type DaemonTargetSource = DaemonPortSource | "url"

export interface ResolvedDaemonPort {
  port: number
  source: DaemonPortSource
  /** True only when the user named the port (flag or AGENTPROTO_DAEMON_PORT), not config/default. */
  explicit: boolean
}

export interface ResolvedDaemonTarget {
  /** `http://127.0.0.1:<port>` (or the explicit URL without a trailing slash). */
  baseUrl: string
  /** The daemon `/mcp` URL. */
  mcpUrl: string
  port: number
  source: DaemonTargetSource
  explicit: boolean
}

/** Parse a port from a number or string. Blank / non-integer / out-of-range → undefined. */
export function parseDaemonPort(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : undefined
  }
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const port = Number(trimmed)
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined
}

/** The port precedence shared by `serve` and every CLI client. */
export function resolveDaemonPort(input: {
  flagPort?: string | number
  env?: NodeJS.ProcessEnv
  configPort?: number
}): ResolvedDaemonPort {
  const env = input.env ?? process.env
  if (input.flagPort !== undefined && input.flagPort !== "") {
    const port = parseDaemonPort(input.flagPort)
    if (port === undefined) throw new InvalidDaemonTargetError(`invalid --port "${String(input.flagPort)}" (must be 1–65535)`)
    return { port, source: "flag", explicit: true }
  }
  const rawEnv = env.AGENTPROTO_DAEMON_PORT
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    const port = parseDaemonPort(rawEnv)
    if (port === undefined) throw new InvalidDaemonTargetError(`invalid AGENTPROTO_DAEMON_PORT "${rawEnv}" (must be 1–65535)`)
    return { port, source: "env", explicit: true }
  }
  if (typeof input.configPort === "number" && Number.isInteger(input.configPort) && input.configPort > 0 && input.configPort <= 65535) {
    return { port: input.configPort, source: "config", explicit: false }
  }
  return { port: DEFAULT_DAEMON_PORT, source: "default", explicit: false }
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "")
}

/** The explicit base URL from the environment, if any. */
export function explicitDaemonBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.AGENTPROTO_DAEMON_URL?.trim()
  if (!raw) return undefined
  return stripTrailingSlash(raw)
}

/** Build a base and `/mcp` URL from an already-decided base URL. */
export function targetFromBaseUrl(baseUrl: string, explicit: boolean, source: DaemonTargetSource = explicit ? "url" : "default"): ResolvedDaemonTarget {
  const base = stripTrailingSlash(baseUrl)
  let port = DEFAULT_DAEMON_PORT
  try {
    const u = new URL(base)
    port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80
  } catch {
    /* keep default port for a malformed URL; the HTTP layer reports it */
  }
  return {
    baseUrl: base,
    mcpUrl: base.endsWith("/mcp") ? base : `${base}/mcp`,
    port,
    source,
    explicit,
  }
}

export function resolveDaemonTargetSync(input: {
  flagPort?: string | number
  env?: NodeJS.ProcessEnv
  configPort?: number
}): ResolvedDaemonTarget {
  const env = input.env ?? process.env
  const explicitUrl = explicitDaemonBaseUrl(env)
  if (explicitUrl !== undefined) {
    const target = targetFromBaseUrl(explicitUrl, true, "url")
    let parsedPort: number | undefined = parseDaemonPort(target.port)
    try {
      parsedPort = parseDaemonPort(new URL(target.mcpUrl).port) ?? parsedPort
    } catch {
      // malformed explicit URL: keep the default port; the HTTP layer reports it
    }
    return { ...target, ...(parsedPort !== undefined ? { port: parsedPort } : {}) }
  }
  const resolved = resolveDaemonPort(input)
  const baseUrl = `http://127.0.0.1:${resolved.port}`
  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    port: resolved.port,
    source: resolved.source,
    explicit: resolved.explicit,
  }
}

export async function resolveDaemonTarget(input: {
  flagPort?: string | number
  env?: NodeJS.ProcessEnv
  configPort?: number
} = {}): Promise<ResolvedDaemonTarget> {
  const env = input.env ?? process.env
  if (explicitDaemonBaseUrl(env) !== undefined) return resolveDaemonTargetSync({ ...input, env })
  let configPort = input.configPort
  if (configPort === undefined) {
    const cfg = await loadConfig().catch(() => null)
    configPort = typeof cfg?.daemon?.port === "number" ? cfg.daemon.port : undefined
  }
  return resolveDaemonTargetSync({ ...input, env, configPort })
}

/** The caller's own agentproto home (`$AGENTPROTO_HOME`, else `$HOME/.agentproto`). */
export function callerAgentprotoHome(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  const accountHome =
    homeDir ??
    (process.platform === "win32"
      ? env.USERPROFILE || env.HOME || homedir()
      : env.HOME || homedir())
  return agentprotoHomeFor(env, accountHome)
}

/** True when a target was named explicitly by the user: the same inputs `resolveDaemonTarget` reads (flag, AGENTPROTO_DAEMON_PORT, AGENTPROTO_DAEMON_URL). */
export function daemonTargetExplicit(env: NodeJS.ProcessEnv = process.env, flagPort?: string | number): boolean {
  if (flagPort !== undefined && flagPort !== "") return true
  if (env.AGENTPROTO_DAEMON_URL !== undefined && env.AGENTPROTO_DAEMON_URL.trim() !== "") return true
  return env.AGENTPROTO_DAEMON_PORT !== undefined && env.AGENTPROTO_DAEMON_PORT.trim() !== ""
}

/** Compare two home paths, following symlinks when the paths exist. */
export function sameDaemonHome(a: string, b: string): boolean {
  const norm = (path: string): string => {
    let resolved = resolve(path)
    try {
      resolved = realpathSync(resolved)
    } catch {
      // The daemon's home may not exist on this machine/caller; compare resolved paths.
    }
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
  }
  return norm(a) === norm(b)
}

/** Stable text for a refused write; names both homes and the explicit overrides. */
export function foreignDaemonRefusal(verb: string, targetUrl: string, callerHome: string, daemonHome: string): string {
  return (
    `agentproto ${verb}: refusing to write to the daemon at ${targetUrl} — it serves another agentproto home.\n` +
    `  daemon home: ${daemonHome}\n` +
    `  this home:   ${callerHome}\n` +
    `  Start a daemon for this home, or target that daemon explicitly with AGENTPROTO_DAEMON_PORT or AGENTPROTO_DAEMON_URL.\n`
  )
}

export type WriteHomeCheck = { ok: true; daemonHome?: string } | { ok: false; message: string; daemonHome: string; callerHome: string }

export interface WriteHomeCheckOptions {
  env?: NodeJS.ProcessEnv
  callerHome?: string
  /** Overrides explicit detection when the caller knows a --port flag was given. */
  explicit?: boolean
  flagPort?: string | number
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** Read the home a daemon serves from `<origin>/health`. Undefined when unknown/unreachable. */
export async function fetchDaemonHealthHome(targetUrl: string, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<string | undefined> {
  let origin: string
  try {
    const u = new URL(targetUrl)
    origin = `${u.protocol}//${u.host}`
  } catch {
    return undefined
  }
  const doFetch = opts.fetchImpl ?? fetch
  try {
    const res = await doFetch(`${origin}/health`, { signal: AbortSignal.timeout(opts.timeoutMs ?? 1200) })
    if (!res.ok) return undefined
    const body = (await res.json()) as { home?: unknown }
    return typeof body.home === "string" && body.home.trim() !== "" ? body.home : undefined
  } catch {
    return undefined
  }
}

/**
 * Refuse a mutating daemon call when the answering daemon's `/health` names
 * another home, unless the target was explicitly given. An unreachable daemon
 * or an older one without `home` is allowed (the call itself reports it).
 */
export async function checkDaemonWriteHome(
  targetUrl: string,
  opts: WriteHomeCheckOptions = {},
  verb = "app",
): Promise<WriteHomeCheck> {
  const env = opts.env ?? process.env
  const explicit = opts.explicit ?? daemonTargetExplicit(env, opts.flagPort)
  if (explicit) return { ok: true }
  const daemonHome = await fetchDaemonHealthHome(targetUrl, { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}), ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) })
  if (daemonHome === undefined) return { ok: true }
  const callerHome = opts.callerHome ?? callerAgentprotoHome(env)
  if (sameDaemonHome(callerHome, daemonHome)) return { ok: true, daemonHome }
  return {
    ok: false,
    daemonHome,
    callerHome,
    message: foreignDaemonRefusal(verb, targetUrl, callerHome, daemonHome),
  }
}

/** The part of an MCP client the forwarding guard needs: listing tools with their annotations. */
export interface ToolListingClient {
  listTools(params?: { cursor?: string }): Promise<{
    tools: { name: string; annotations?: { readOnlyHint?: boolean } }[]
    nextCursor?: string
  }>
}

/** The part of an MCP client the forwarding guard wraps. */
export interface ToolCallingClient {
  callTool(params: { name: string }, ...rest: unknown[]): Promise<unknown>
}

const readOnlyListings = new WeakMap<object, { at: number; names: Promise<ReadonlySet<string> | undefined> }>()

/**
 * Whether the daemon declares a tool read-only (`readOnlyHint` in its listing).
 * A tool the daemon does not list, or a listing that cannot be read, is not
 * read-only: an unknown access is treated as a write.
 */
export async function isReadOnlyTool(client: ToolListingClient, name: string, ttlMs = 60_000): Promise<boolean> {
  const now = Date.now()
  let entry = readOnlyListings.get(client)
  if (entry === undefined || now - entry.at > ttlMs) {
    const names = (async (): Promise<ReadonlySet<string> | undefined> => {
      try {
        const out = new Set<string>()
        let cursor: string | undefined
        do {
          const page = await client.listTools(cursor !== undefined ? { cursor } : undefined)
          for (const t of page.tools) if (t.annotations?.readOnlyHint === true) out.add(t.name)
          cursor = page.nextCursor
        } while (cursor !== undefined)
        return out
      } catch {
        return undefined
      }
    })()
    entry = { at: now, names }
    readOnlyListings.set(client, entry)
  }
  return (await entry.names)?.has(name) === true
}

/**
 * The foreign-home check for a path that forwards tool calls to a daemon
 * (`mcp-bridge`, `app serve` / `app dev`, `mcp-app`). One guard per target:
 * it resolves to the refusal text, or undefined when the call may go on.
 * A verdict is kept for a short while so a burst of calls probes `/health`
 * once, but only when the answer named a home: an unreachable daemon or one
 * without `home` is asked again on the next call. A read is never held back
 * (`readOnly`); a call of unknown access is checked like a write.
 */
export function createForwardGuard(
  targetUrl: string,
  opts: WriteHomeCheckOptions & { verb?: string; ttlMs?: number } = {},
): (readOnly?: boolean) => Promise<string | undefined> {
  const { verb = "tool call", ttlMs = 30_000, ...check } = opts
  let cached: { at: number; message: string | undefined } | undefined
  return async (readOnly = false) => {
    if (readOnly) return undefined
    const now = Date.now()
    if (cached !== undefined && now - cached.at < ttlMs) return cached.message
    const verdict = await checkDaemonWriteHome(targetUrl, check, verb)
    const message = verdict.ok ? undefined : verdict.message
    if (!verdict.ok || verdict.daemonHome !== undefined) cached = { at: now, message }
    return message
  }
}

/** What a forwarding path returns for a refused call: an MCP error result carrying the refusal text. */
export function refusedToolResult(message: string): { isError: true; content: { type: "text"; text: string }[] } {
  return { isError: true, content: [{ type: "text", text: message }] }
}

/**
 * Put the foreign-home guard in front of `client.callTool`. Only for a client
 * that forwards someone else's tool calls to the local daemon (`app serve`,
 * `app dev`); a tool the daemon lists as read-only still goes through.
 */
export function guardClientCalls<C extends ToolListingClient & ToolCallingClient>(
  client: C,
  targetUrl: string,
  verb: string,
  opts: WriteHomeCheckOptions = {},
): C {
  const guard = createForwardGuard(targetUrl, { ...opts, verb })
  const callTool = client.callTool.bind(client)
  Object.defineProperty(client, "callTool", {
    configurable: true,
    writable: true,
    value: async (params: { name: string }, ...rest: unknown[]): Promise<unknown> => {
      const readOnly = typeof params?.name === "string" && (await isReadOnlyTool(client, params.name))
      const refusal = await guard(readOnly)
      return refusal !== undefined ? refusedToolResult(refusal) : callTool(params, ...rest)
    },
  })
  return client
}
