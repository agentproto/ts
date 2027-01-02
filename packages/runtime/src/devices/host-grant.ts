import { realpath, stat } from "node:fs/promises"
import { posix, win32 } from "node:path"
import { z } from "zod"
import type { HostGrant } from "@agentproto/pairing-host"
import type { SessionDescriptor } from "../sessions/descriptor.js"
import type { SpawnAgentSessionResult } from "../spawn/session-spawn.js"

const action = z.enum(["start", "prompt", "read", "stop"])
const hostGrant = z.object({
  v: z.literal(1),
  actions: z.array(action),
  folders: z.array(z.string().min(1)),
  confinement: z.enum(["enforced", "start-only"]),
  maxSessions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
}).strict()

const messages = {
  host_grant_action: "This linked host does not allow that action.",
  host_grant_folder: "This linked host does not allow that folder.",
  host_grant_session: "This linked host does not allow access to that session.",
  host_grant_expired: "The permissions for this linked host have expired.",
  host_grant_confinement: "This linked host cannot apply the requested confinement.",
  host_grant_invalid: "The permissions for this linked host are unavailable.",
} as const

type Code = keyof typeof messages
const refusal = (code: Code) => ({ code, message: messages[code] })
const denied = (code: Code) => Response.json({ error: code, message: messages[code] }, { status: 403 })

/** Only ordinary absolute filesystem paths. Windows extended paths are
 * reduced to their drive/UNC form; other device namespaces are excluded. */
function absoluteFolder(value: string): string | undefined {
  if (value.includes("\0")) return undefined
  if (process.platform !== "win32") {
    return posix.isAbsolute(value) && !value.split("/").includes("..") ? value : undefined
  }
  const normalized = value.replaceAll("/", "\\")
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\(?=[a-z]:\\)/i, "")
  if (!/^(?:[a-z]:\\|\\\\[^\\/:*?"<>|]+\\[^\\/:*?"<>|]+(?:\\|$))/i.test(normalized)) return undefined
  // Win32 also normalizes trailing spaces and dots inside a segment.
  if (normalized.replace(/^[a-z]:/i, "").split("\\")
    .some(segment => /[:?*<>|"]|[. ]$/.test(segment))) return undefined
  return normalized
}

async function realFolder(value: string): Promise<string | undefined> {
  const absolute = absoluteFolder(value)
  if (!absolute) return undefined
  try {
    const canonical = absoluteFolder(await realpath(absolute))
    return canonical && (await stat(canonical)).isDirectory() ? canonical : undefined
  } catch {
    return undefined
  }
}

/** A stored root names its real directory, including after a filesystem change. */
async function canonicalGrantRoot(folder: string): Promise<string | undefined> {
  const recordedRoot = absoluteFolder(folder)
  if (!recordedRoot) return undefined
  const root = await realFolder(recordedRoot)
  const path = process.platform === "win32" ? win32 : posix
  return root && path.relative(recordedRoot, root) === "" ? root : undefined
}

async function permittedFolder(grant: HostGrant, cwd: string): Promise<string | undefined> {
  const target = await realFolder(cwd)
  if (!target) return undefined
  const path = process.platform === "win32" ? win32 : posix
  for (const folder of grant.folders) {
    const root = await canonicalGrantRoot(folder)
    if (!root) continue
    const relative = path.relative(root, target)
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) continue
    if (process.platform === "win32") {
      // Windows volumes can contain case-sensitive directories. Confirm the
      // candidate ancestor resolves to the same directory as the grant root.
      let ancestor = target
      for (const _segment of relative.split(path.sep).filter(Boolean)) ancestor = path.dirname(ancestor)
      try {
        const [expected, actual] = await Promise.all([stat(root, { bigint: true }), stat(ancestor, { bigint: true })])
        if (expected.ino === 0n || expected.ino !== actual.ino || expected.dev !== actual.dev) continue
      } catch {
        continue
      }
    }
    return target
  }
  return undefined
}

const hostGrantStatus = z.object({
  startAllowed: z.boolean(),
  actions: z.array(action),
  confinement: z.enum(["enforced", "start-only"]).nullable(),
})

export type HostGrantStatus = z.infer<typeof hostGrantStatus>

export function parseHostGrantStatus(body: Uint8Array): HostGrantStatus | undefined {
  const parsed = hostGrantStatus.safeParse(parseBody(body))
  return parsed.success ? parsed.data : undefined
}

const noAccess: HostGrantStatus = { startAllowed: false, actions: [], confinement: null }

const sessionId = z.string().regex(/^sess_[a-zA-Z0-9_-]+$/)
const empty = z.object({}).strict()
const slug = z.string().regex(/^[a-zA-Z0-9_.-]+$/).max(128)
const startArgs = z.object({
  adapter: slug,
  cwd: z.string().optional(),
  workspaceSlug: slug.optional(),
  deviceBridge: z.literal(true).optional(),
  role: slug.optional(),
  label: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  route: z.object({ gateway: slug }).strict().optional(),
  posture: z.enum(["default", "plan", "read-only"]).optional(),
  mcpServers: z.tuple([]).optional(),
  worktree: z.literal(false).optional(),
}).strict()

const sessionTools = {
  agent_prompt: { action: "prompt", args: z.object({ sessionId, prompt: z.string(), interrupt: z.boolean().optional() }).strict() },
  agent_interrupt: { action: "prompt", args: z.object({ sessionId }).strict() },
  agent_kill: { action: "stop", args: z.object({ sessionId }).strict() },
  agent_output: { action: "read", args: z.object({ sessionId, lastN: z.number().int().min(1).max(10_000).optional() }).strict() },
  session_usage: { action: "read", args: z.object({ idOrName: sessionId }).strict() },
  session_monitor: { action: "read", args: z.object({
    sessionIds: z.array(sessionId).min(1).max(100),
    timeoutMs: z.number().int().min(1_000).max(49_000).optional(),
    event: z.enum(["any", "turn-end", "awaiting-input", "exited"]).optional(),
    since: z.number().int().nonnegative().optional(),
  }).strict() },
  session_events_poll: { action: "read", args: z.union([
    // The device bridge uses an empty call to get a cursor with no replay.
    empty,
    z.object({
      sessionIds: z.array(sessionId).min(1).max(100),
      since: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }).strict(),
  ]) },
} as const

const rpcEnvelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
}).strict()
const toolCall = z.object({ name: z.string(), arguments: z.unknown().optional() }).strict()
const initialization = z.object({
  protocolVersion: z.string(),
  capabilities: empty,
  clientInfo: z.object({ name: z.string(), version: z.string() }).strict(),
}).strict()
const promptBody = z.object({
  prompt: z.string(),
  queue: z.boolean().optional(),
  interrupt: z.boolean().optional(),
  force: z.boolean().optional(),
}).strict()

function readableSessionPath(path: string): { id: string; path: string } | undefined {
  const target = path.replace(/^\/device-spawn/, "")
  const match = /^\/sessions\/(sess_[a-zA-Z0-9_-]+)(\/events(?:\/stream)?|\/output)?(?:\?([^#]*))?$/.exec(target)
  if (!match) return undefined
  const [, id, suffix, query] = match
  const seen = new Set<string>()
  for (const [key, value] of new URLSearchParams(query)) {
    if (seen.has(key)) return undefined
    seen.add(key)
    if (suffix === "/output") {
      if (key === "lastN" && /^\d+$/.test(value)) continue
      if (key === "clean" && /^(?:true|false|1|0)$/.test(value)) continue
    }
    if (suffix?.startsWith("/events") && (key === "since" || key === "limit") && /^\d+$/.test(value)) continue
    return undefined
  }
  return { id: id!, path: target }
}

function parseBody(body: Uint8Array | undefined): unknown {
  try {
    return body ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) : undefined
  } catch {
    return undefined
  }
}

type StartRequest = z.infer<typeof startArgs>
export type HostGrantStartArgs = StartRequest & { cwd: string }
export interface HostGrantLaunch {
  fingerprint: string
  beforeStart(cwd: string): Promise<string>
}

export interface HostGrantPolicyOptions {
  /** Enable only with live channel revocation wired on the host. */
  enabled: boolean
  spawnAllowed(): Promise<boolean>
  readGrant(fingerprint: string): Promise<unknown>
  workspaceFolder?(slug: string): Promise<string | undefined>
  getSession(id: string): SessionDescriptor | undefined
  listSessions(): SessionDescriptor[]
  start(args: HostGrantStartArgs, launch: HostGrantLaunch): Promise<SpawnAgentSessionResult>
}

export function createHostGrantPolicy(options: HostGrantPolicyOptions) {
  if (!options.enabled) {
    return {
      status: async (_fingerprint: string): Promise<HostGrantStatus> => noAccess,
      authorizeFrame: async (_fingerprint: string, _type: string) => undefined,
      routeHttp: async (
        _fingerprint: string,
        _request: { method: string; path: string; body: Uint8Array | undefined; signal: AbortSignal },
      ): Promise<Response | { path: string } | undefined> => undefined,
    }
  }
  const pendingStarts = new Map<string, number>()
  const managed = new Set<string>()

  async function current(fingerprint: string): Promise<{ grant?: HostGrant; code?: Code }> {
    if (!options.enabled) return {}
    try {
      const raw = await options.readGrant(fingerprint)
      // Removing a managed grant is a revocation. A channel that saw a grant
      // must not fall through to legacy dispatch when the record loses it.
      if (raw === undefined) return managed.has(fingerprint) ? { code: "host_grant_invalid" } : {}
      managed.add(fingerprint)
      const parsed = hostGrant.safeParse(raw)
      if (!parsed.success || parsed.data.folders.some(folder => !absoluteFolder(folder))) return { code: "host_grant_invalid" }
      const grant = parsed.data as HostGrant
      if (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) return { grant, code: "host_grant_expired" }
      for (const folder of grant.folders) {
        if (!await canonicalGrantRoot(folder)) return { code: "host_grant_invalid" }
      }
      if (!await options.spawnAllowed()) return { grant, code: "host_grant_action" }
      return { grant }
    } catch {
      return { code: "host_grant_invalid" }
    }
  }

  async function status(fingerprint: string): Promise<HostGrantStatus> {
    return summarize(await current(fingerprint))
  }

  async function summarize(state: Awaited<ReturnType<typeof current>>): Promise<HostGrantStatus> {
    if (state.code) return noAccess
    if (!state.grant) {
      return await options.spawnAllowed()
        ? { startAllowed: true, actions: ["start", "prompt", "read", "stop"], confinement: "start-only" }
        : noAccess
    }
    const { grant } = state
    const canDrive = grant.confinement === "start-only" && process.platform !== "win32"
    const actions = [...new Set(grant.actions)].filter(value =>
      value === "start" ? canDrive && grant.maxSessions !== 0 : value !== "prompt" || canDrive)
    return {
      startAllowed: actions.includes("start") && grant.folders.length > 0,
      actions,
      confinement: canDrive ? grant.confinement : null,
    }
  }

  async function owns(fingerprint: string, grant: HostGrant, ids: string[]): Promise<boolean> {
    for (const id of ids) {
      const row = options.getSession(id)
      if (row?.id !== id || row.hostGrantFingerprint !== fingerprint || !row.cwd || !await permittedFolder(grant, row.cwd)) return false
    }
    return true
  }

  async function start(fingerprint: string, args: StartRequest, id: string | number, signal: AbortSignal): Promise<Response> {
    let reserved = false
    let rejected: Code | undefined
    try {
      const beforeStart = async (cwd?: string) => {
        const state = await current(fingerprint)
        const grant = state.grant
        let code: Code | undefined = state.code
        let folder: string | undefined
        if (!code && (!grant || !grant.actions.includes("start") || signal.aborted)) code = "host_grant_action"
        if (!code && grant) {
          if (grant.confinement !== "start-only" || process.platform === "win32") code = "host_grant_confinement"
          else {
            const workspace = args.workspaceSlug === undefined ? undefined : await options.workspaceFolder?.(args.workspaceSlug)
            const requested = cwd ?? workspace ?? (grant.folders.length === 1 ? grant.folders[0] : undefined)
            if (args.workspaceSlug !== undefined && (!workspace || !await permittedFolder(grant, workspace))) code = "host_grant_folder"
            else if (!requested || !(folder = await permittedFolder(grant, requested))) code = "host_grant_folder"
          }
        }
        const pending = pendingStarts.get(fingerprint) ?? 0
        if (!code && grant?.maxSessions !== undefined) {
          const running = options.listSessions().filter(row =>
            row.hostGrantFingerprint === fingerprint && (row.status === "running" || row.status === "starting")).length
          if (running + pending + (reserved ? 0 : 1) > grant.maxSessions) code = "host_grant_session"
        }
        if (signal.aborted) code = "host_grant_action"
        if (code || folder === undefined) {
          rejected = code ?? "host_grant_invalid"
          throw new Error(messages[rejected])
        }
        if (!reserved) {
          pendingStarts.set(fingerprint, pending + 1)
          reserved = true
        }
        return folder
      }
      const cwd = await beforeStart(args.cwd)
      const result = await options.start({ ...args, cwd }, { fingerprint, beforeStart })
      if (rejected) return denied(rejected)
      return Response.json({
        jsonrpc: "2.0", id,
        result: result.ok
          ? { content: [{ type: "text", text: JSON.stringify({ id: result.descriptor.id }) }] }
          : { isError: true, content: [{ type: "text", text: "The linked host could not start the session." }] },
      })
    } catch {
      return denied(rejected ?? "host_grant_invalid")
    } finally {
      if (reserved) {
        const remaining = (pendingStarts.get(fingerprint) ?? 1) - 1
        if (remaining === 0) pendingStarts.delete(fingerprint)
        else pendingStarts.set(fingerprint, remaining)
      }
    }
  }

  return {
    status,
    async authorizeFrame(fingerprint: string, type: string) {
      if (type === "ping" || type === "pong") return undefined
      const state = await current(fingerprint)
      return state.code || state.grant ? refusal(state.code ?? "host_grant_action") : undefined
    },
    async routeHttp(fingerprint: string, request: {
      method: string
      path: string
      body: Uint8Array | undefined
      signal: AbortSignal
    }): Promise<Response | { path: string } | undefined> {
      const { method, path, body, signal } = request
      const state = await current(fingerprint)
      if (method === "GET" && body === undefined && path === "/device-spawn/status" &&
          state.code !== "host_grant_invalid" && state.code !== "host_grant_expired") {
        return Response.json(await summarize(state))
      }
      if (state.code) return denied(state.code)
      const grant = state.grant
      if (!grant) return undefined
      if (typeof path !== "string") return denied("host_grant_action")

      if (method === "POST" && (path === "/device-spawn/mcp" || path === "/mcp")) {
        const rpc = rpcEnvelope.safeParse(parseBody(body))
        if (!rpc.success) return denied("host_grant_action")
        const { method: rpcMethod, id, params } = rpc.data
        if (rpcMethod === "initialize" && id !== undefined && initialization.safeParse(params).success) return { path: "/mcp" }
        if (rpcMethod === "notifications/initialized" && id === undefined && params === undefined) return new Response(null, { status: 202 })
        const call = toolCall.safeParse(params)
        if (rpcMethod !== "tools/call" || id === undefined || !call.success) return denied("host_grant_action")
        const { name, arguments: args } = call.data
        if (name === "agent_start") {
          if (!grant.actions.includes("start")) return denied("host_grant_action")
          const parsed = startArgs.safeParse(args)
          if (!parsed.success) {
            const raw = args as Record<string, unknown> | undefined
            return denied(raw?.worktree !== undefined || (raw?.cwd !== undefined && typeof raw.cwd !== "string") ? "host_grant_folder" : "host_grant_action")
          }
          return start(fingerprint, parsed.data, id, signal)
        }
        if (!Object.hasOwn(sessionTools, name)) return denied("host_grant_action")
        const rule = sessionTools[name as keyof typeof sessionTools]
        if (!grant.actions.includes(rule.action)) return denied("host_grant_action")
        if (rule.action === "prompt" && (grant.confinement !== "start-only" || process.platform === "win32")) return denied("host_grant_confinement")
        const parsed = rule.args.safeParse(args ?? {})
        if (!parsed.success) return denied("host_grant_action")
        const values = parsed.data as { sessionId?: string; idOrName?: string; sessionIds?: string[] }
        const ids = values.sessionIds ?? (values.sessionId ? [values.sessionId] : values.idOrName ? [values.idOrName] : [])
        return await owns(fingerprint, grant, ids) ? { path: "/mcp" } : denied("host_grant_session")
      }

      const read = readableSessionPath(path)
      if (method === "GET" && body === undefined && read) {
        if (!grant.actions.includes("read")) return denied("host_grant_action")
        return await owns(fingerprint, grant, [read.id])
          ? { path: read.path }
          : denied("host_grant_session")
      }

      const prompt = /^\/device-prompt\/(sess_[a-zA-Z0-9_-]+)(\?wait=(?:true|false))?$/.exec(path)
      if (method === "POST" && prompt && promptBody.safeParse(parseBody(body)).success) {
        if (!grant.actions.includes("prompt")) return denied("host_grant_action")
        if (grant.confinement !== "start-only" || process.platform === "win32") return denied("host_grant_confinement")
        return await owns(fingerprint, grant, [prompt[1]!])
          ? { path: `/sessions/${prompt[1]}/prompt${prompt[2] ?? ""}` }
          : denied("host_grant_session")
      }
      return denied("host_grant_action")
    },
  }
}
