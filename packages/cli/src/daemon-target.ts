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
import { AsyncLocalStorage } from "node:async_hooks"
import { readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { loadConfig } from "@agentproto/runtime/config"
import { agentprotoHomeFor } from "@agentproto/runtime/agentproto-home"

/** config.json's documented default daemon port. */
export const DEFAULT_DAEMON_PORT = 18790

/** A port the user named (flag or AGENTPROTO_DAEMON_PORT) that is not a valid port. The CLI prints its message without a stack. */
export class InvalidDaemonTargetError extends Error {
  override readonly name = "InvalidDaemonTargetError"
}

/** Explicit daemon selection carried from a command dispatcher to the shared resolver. */
export interface DaemonTargetOption {
  /** A base URL (`http://host:port`) or `host:port`. */
  flagUrl?: string
  /** A port from an explicit option (`--daemon 18999`). */
  flagPort?: string
}

const daemonTargetOptionStorage = new AsyncLocalStorage<DaemonTargetOption | undefined>()

/** Run `fn` with an explicit CLI daemon option visible to every resolver call in it. */
export function withDaemonTargetOption<T>(option: DaemonTargetOption | undefined, fn: () => Promise<T>): Promise<T> {
  if (option === undefined) return fn()
  return daemonTargetOptionStorage.run(option, fn)
}

/** The CLI option currently in force, if any. */
export function currentDaemonTargetOption(): DaemonTargetOption | undefined {
  return daemonTargetOptionStorage.getStore()
}

/** Parse the value of `--daemon <url|port>` into a resolver option. */
export function daemonTargetOptionFromValue(raw: string): DaemonTargetOption {
  const value = raw.trim()
  if (value === "") throw new InvalidDaemonTargetError("--daemon needs a URL or port")
  const port = parseDaemonPort(value)
  if (port !== undefined) return { flagPort: String(port) }
  if (/^\d+$/.test(value)) throw new InvalidDaemonTargetError(`invalid --daemon port "${value}" (must be 1–65535)`)
  let candidate = value
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `http://${candidate}`
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new InvalidDaemonTargetError(`invalid --daemon URL "${value}"`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidDaemonTargetError(`invalid --daemon URL "${value}" (must be http:// or https://)`)
  }
  if (parsed.hostname === "") throw new InvalidDaemonTargetError(`invalid --daemon URL "${value}"`)
  return { flagUrl: stripTrailingSlash(candidate) }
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

/** Daemon selection input. `flagUrl` / `flagPort` are explicit CLI options. */
export interface DaemonTargetInput {
  flagPort?: string | number
  flagUrl?: string
  env?: NodeJS.ProcessEnv
  configPort?: number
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

function targetFromPort(port: number, source: DaemonPortSource, explicit: boolean): ResolvedDaemonTarget {
  const baseUrl = `http://127.0.0.1:${port}`
  return { baseUrl, mcpUrl: `${baseUrl}/mcp`, port, source, explicit }
}

function portFromBaseUrl(baseUrl: string): number | undefined {
  try {
    const u = new URL(baseUrl)
    return parseDaemonPort(u.port) ?? parseDaemonPort(u.protocol === "https:" ? "443" : "80")
  } catch {
    return undefined
  }
}

export function resolveDaemonTargetSync(input: DaemonTargetInput = {}): ResolvedDaemonTarget {
  const env = input.env ?? process.env
  const inputUrl = input.flagUrl !== undefined && input.flagUrl.trim() !== "" ? input.flagUrl : undefined
  const inputPort = input.flagPort !== undefined && String(input.flagPort).trim() !== "" ? input.flagPort : undefined
  const ambient = currentDaemonTargetOption()
  // Caller's own explicit input wins over the ambient option as a pair: an
  // ambient URL must not override a directly passed flagPort (or vice versa).
  const useAmbient = inputUrl === undefined && inputPort === undefined
  const flagUrl = useAmbient ? ambient?.flagUrl : inputUrl
  const flagPort = useAmbient ? ambient?.flagPort : inputPort

  // An explicit CLI option wins over the environment, config and the default.
  if (flagUrl !== undefined && flagUrl.trim() !== "") {
    const target = targetFromBaseUrl(flagUrl.trim(), true, "url")
    const port = portFromBaseUrl(target.baseUrl)
    return { ...target, ...(port !== undefined ? { port } : {}) }
  }
  if (flagPort !== undefined && String(flagPort).trim() !== "") {
    const port = parseDaemonPort(flagPort)
    if (port === undefined) throw new InvalidDaemonTargetError(`invalid --daemon port "${String(flagPort)}" (must be 1–65535)`)
    return targetFromPort(port, "flag", true)
  }

  const envUrl = explicitDaemonBaseUrl(env)
  if (envUrl !== undefined) {
    const target = targetFromBaseUrl(envUrl, true, "url")
    const parsedPort = portFromBaseUrl(target.baseUrl) ?? parseDaemonPort(target.port)
    return { ...target, ...(parsedPort !== undefined ? { port: parsedPort } : {}) }
  }
  const resolved = resolveDaemonPort({
    env,
    ...(typeof input.configPort === "number" ? { configPort: input.configPort } : {}),
  })
  return targetFromPort(resolved.port, resolved.source, resolved.explicit)
}

export async function resolveDaemonTarget(input: DaemonTargetInput = {}): Promise<ResolvedDaemonTarget> {
  const ambient = currentDaemonTargetOption()
  const inputHasOption =
    (input.flagUrl !== undefined && input.flagUrl.trim() !== "") ||
    (input.flagPort !== undefined && String(input.flagPort).trim() !== "")
  const merged: DaemonTargetInput = inputHasOption
    ? { ...input }
    : {
        ...input,
        ...(ambient?.flagUrl !== undefined ? { flagUrl: ambient.flagUrl } : {}),
        ...(ambient?.flagPort !== undefined ? { flagPort: ambient.flagPort } : {}),
      }
  const env = merged.env ?? process.env
  const hasOption =
    (merged.flagUrl !== undefined && merged.flagUrl.trim() !== "") ||
    (merged.flagPort !== undefined && String(merged.flagPort).trim() !== "")
  if (hasOption) return resolveDaemonTargetSync({ ...merged, env })
  if (explicitDaemonBaseUrl(env) !== undefined || (env.AGENTPROTO_DAEMON_PORT ?? "").trim() !== "") {
    return resolveDaemonTargetSync({ ...merged, env })
  }
  let configPort = merged.configPort
  if (configPort === undefined) {
    const cfg = await loadConfig().catch(() => null)
    configPort = typeof cfg?.daemon?.port === "number" ? cfg.daemon.port : undefined
  }
  return resolveDaemonTargetSync({ ...merged, env, configPort })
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

/** True when a target was named explicitly by the user: the same inputs `resolveDaemonTarget` reads (flag URL/port, AGENTPROTO_DAEMON_PORT, AGENTPROTO_DAEMON_URL, or an active CLI option). */
export function daemonTargetExplicit(env: NodeJS.ProcessEnv = process.env, flagPort?: string | number, flagUrl?: string): boolean {
  if (flagUrl !== undefined && flagUrl.trim() !== "") return true
  if (flagPort !== undefined && String(flagPort).trim() !== "") return true
  const ambient = currentDaemonTargetOption()
  if (ambient?.flagUrl !== undefined && ambient.flagUrl.trim() !== "") return true
  if (ambient?.flagPort !== undefined && String(ambient.flagPort).trim() !== "") return true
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

/** Extra identity fields shown in a refusal when `/health` named them. */
export interface ForeignDaemonDetails {
  mismatch?: "home" | "instance" | "workspace" | "identity"
  instanceId?: string
  workspace?: string
  callerInstanceId?: string
  expectedWorkspace?: string
}

/** Stable text for a refused operation; names which identity component mismatched and the explicit overrides. */
export function foreignDaemonRefusal(
  verb: string,
  targetUrl: string,
  callerHome: string,
  daemonHome: string,
  action: "write" | "use" = "write",
  details: ForeignDaemonDetails = {},
): string {
  const mismatch = details.mismatch ?? "home"
  const reason =
    mismatch === "home"
      ? "it serves another agentproto home."
      : mismatch === "instance"
        ? "it is a different daemon instance than this home."
        : mismatch === "workspace"
          ? "it serves a different workspace than this config expects."
          : "its daemon identity does not match this home/config."
  const lines = [
    `agentproto ${verb}: refusing to ${action === "use" ? "use" : "write to"} the daemon at ${targetUrl} — ${reason}`,
    ...(daemonHome !== "" && daemonHome !== "(not reported)"
      ? [`  daemon home: ${daemonHome}`]
      : mismatch === "home"
        ? ["  daemon home: (not reported)"]
        : []),
    ...(details.instanceId !== undefined ? [`  daemon instance: ${details.instanceId}`] : []),
    ...(details.workspace !== undefined ? [`  daemon workspace: ${details.workspace}`] : []),
    `  this home:   ${callerHome}`,
    ...(details.callerInstanceId !== undefined ? [`  this instance: ${details.callerInstanceId}`] : []),
    ...(details.expectedWorkspace !== undefined ? [`  configured workspace: ${details.expectedWorkspace}`] : []),
    `  Start a daemon for this home, or target that daemon explicitly with --daemon <url|port>, AGENTPROTO_DAEMON_PORT or AGENTPROTO_DAEMON_URL.`,
  ]
  return `${lines.join("\n")}\n`
}

export type WriteHomeCheck =
  | { ok: true; daemonHome?: string; health?: DaemonHealthInfo }
  | { ok: false; message: string; daemonHome: string; callerHome: string; health?: DaemonHealthInfo }

export interface WriteHomeCheckOptions {
  env?: NodeJS.ProcessEnv
  callerHome?: string
  /** Overrides explicit detection when the caller knows a --port flag was given. */
  explicit?: boolean
  flagPort?: string | number
  flagUrl?: string
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface CheckDaemonIdentityOptions extends WriteHomeCheckOptions {
  action?: "use" | "write"
  /** Already-fetched `/health` body, to avoid a second request. */
  health?: DaemonHealthInfo
  /** Workspace the caller's config expects the daemon to serve. */
  expectedWorkspace?: string
}

/** The identity fields a daemon's public `/health` answer carries. */
export interface DaemonHealthInfo {
  url: string
  status?: string
  home?: string
  instanceId?: string
  workspace?: string
  version?: string | null
  pid?: number
  [key: string]: unknown
}

/** Read `<origin>/health` for a daemon target. Undefined when unreachable or not a JSON object. */
export async function fetchDaemonHealthInfo(targetUrl: string, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<DaemonHealthInfo | undefined> {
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
    const body = (await res.json()) as unknown
    if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined
    const record = body as Record<string, unknown>
    // Build only from validated fields: an invalid/blank value must be absent,
    // never left behind by a spread of the raw JSON body.
    const info: DaemonHealthInfo = { url: origin }
    if (typeof record.status === "string") info.status = record.status
    if (typeof record.home === "string" && record.home.trim() !== "") info.home = record.home
    if (typeof record.instanceId === "string" && record.instanceId.trim() !== "") info.instanceId = record.instanceId
    if (typeof record.workspace === "string" && record.workspace.trim() !== "") info.workspace = record.workspace
    if (typeof record.version === "string" || record.version === null) info.version = record.version
    if (typeof record.pid === "number" && Number.isFinite(record.pid)) info.pid = record.pid
    return info
  } catch {
    return undefined
  }
}

/** Read the home a daemon serves from `<origin>/health`. Undefined when unknown/unreachable. */
export async function fetchDaemonHealthHome(targetUrl: string, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<string | undefined> {
  return (await fetchDaemonHealthInfo(targetUrl, opts))?.home
}

function callerInstanceId(callerHome: string): string | undefined {
  try {
    const value = readFileSync(join(callerHome, "instance-id"), "utf8").trim()
    return value !== "" ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Refuse an operation when the answering daemon serves another home/config.
 * `/health.home` is authoritative when present; otherwise (or as well) the
 * persisted `instance-id` of the caller's home and the configured workspace
 * identify a mismatch (an old daemon without `home`, or a custom HOME falling
 * back to the main daemon's port). An unreachable daemon is allowed (the call
 * itself reports it). Explicit targets skip the check.
 */
export async function checkDaemonIdentity(
  targetUrl: string,
  opts: CheckDaemonIdentityOptions = {},
  verb = "app",
): Promise<WriteHomeCheck> {
  const env = opts.env ?? process.env
  const explicit = opts.explicit ?? daemonTargetExplicit(env, opts.flagPort, opts.flagUrl)
  const fetched =
    opts.health === undefined && !explicit
      ? await fetchDaemonHealthInfo(targetUrl, {
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        })
      : undefined
  if (explicit) return { ok: true }
  const rawHealth: unknown = opts.health !== undefined ? opts.health : fetched
  const health =
    rawHealth !== null && typeof rawHealth === "object" && !Array.isArray(rawHealth)
      ? (rawHealth as DaemonHealthInfo)
      : undefined
  if (health === undefined) return { ok: true }
  const daemonHome =
    typeof (health as { home?: unknown }).home === "string" && (health as { home: string }).home.trim() !== ""
      ? (health as { home: string }).home
      : undefined
  const daemonInstance =
    typeof (health as { instanceId?: unknown }).instanceId === "string" && (health as { instanceId: string }).instanceId.trim() !== ""
      ? (health as { instanceId: string }).instanceId
      : undefined
  const daemonWorkspace =
    typeof (health as { workspace?: unknown }).workspace === "string" && (health as { workspace: string }).workspace.trim() !== ""
      ? (health as { workspace: string }).workspace
      : undefined
  if (daemonHome === undefined && daemonInstance === undefined && daemonWorkspace === undefined) return { ok: true }
  const callerHome = opts.callerHome ?? callerAgentprotoHome(env)
  const localInstance = callerInstanceId(callerHome)
  const homeMismatch = daemonHome !== undefined && !sameDaemonHome(callerHome, daemonHome)
  let instanceMismatch = false
  if (daemonInstance !== undefined) {
    if (localInstance !== undefined) instanceMismatch = daemonInstance !== localInstance
    else if (daemonHome === undefined || !sameDaemonHome(callerHome, daemonHome)) instanceMismatch = true
  }
  const workspaceMismatch =
    opts.expectedWorkspace !== undefined &&
    daemonWorkspace !== undefined &&
    !sameDaemonHome(opts.expectedWorkspace, daemonWorkspace)
  if (!homeMismatch && !instanceMismatch && !workspaceMismatch) {
    return { ok: true, ...(daemonHome !== undefined ? { daemonHome } : {}), health }
  }
  const mismatch: "home" | "instance" | "workspace" = homeMismatch ? "home" : instanceMismatch ? "instance" : "workspace"
  const message = foreignDaemonRefusal(
    verb,
    targetUrl,
    callerHome,
    daemonHome ?? "(not reported)",
    opts.action ?? "write",
    {
      mismatch,
      ...(daemonInstance !== undefined ? { instanceId: daemonInstance } : {}),
      ...(daemonWorkspace !== undefined ? { workspace: daemonWorkspace } : {}),
      ...(localInstance !== undefined ? { callerInstanceId: localInstance } : {}),
      ...(opts.expectedWorkspace !== undefined ? { expectedWorkspace: opts.expectedWorkspace } : {}),
    },
  )
  return { ok: false, message, daemonHome: daemonHome ?? "", callerHome, health }
}

/**
 * Refuse a mutating daemon call when the answering daemon serves another
 * home/config, unless the target was explicitly given.
 */
export async function checkDaemonWriteHome(
  targetUrl: string,
  opts: WriteHomeCheckOptions = {},
  verb = "app",
): Promise<WriteHomeCheck> {
  return checkDaemonIdentity(targetUrl, { ...opts, action: "write" }, verb)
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
