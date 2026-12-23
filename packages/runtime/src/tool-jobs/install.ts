/**
 * Wiring of the tool-call detach feature for `index.ts`
 * (docs/design/tool-call-detach.md, sections 3 and 4): one call at boot, one per
 * MCP request. Keeps the daemon entry point to a couple of lines.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import type { Grant } from "@agentproto/policy"

import { loadConfig } from "../config/config.js"
import { toolDenyRefusal } from "../tools/tool-deny-gate.js"
import { isBuiltinDetachTool, isDetachRunTool, resolveDetach } from "./detach-config.js"
import { createReportDeliveryPort, type DeliveryPortEvents, type DeliveryPortRegistry } from "./delivery-port.js"
import { exposedTargetOf } from "./exposed-targets.js"
import { toolJobRegistry } from "./registry.js"
import { createReportBatcher } from "./report.js"
import { cancelJobsOnSessionKill, holdsOpenToolJob, KEEP_JOBS_REASONS, toolJobWaitingSource, type ToolJobKillEvents } from "./session-state.js"
import { waitAdapterOf } from "./wait-adapters.js"
import { registerToolJobTools } from "./tools.js"
import type { DetachSetting } from "./types.js"
import { withToolDetach, type ToolDetachSettings } from "./with-tool-detach.js"

const SECRET_KEY = /token|secret|password|passwd|api[-_]?key|authorization|credential|cookie/i
/** Secret-looking values wherever they sit: bearer / basic credentials, common token shapes. */
const SECRET_VALUE = /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:gh[pousr]_|sk-|xox[abprs]-|AKIA)[A-Za-z0-9_-]{8,}|\bauthorization:\s*\S+(?:\s+\S+)?/gi

/** `agent_start` arguments a job record keeps: routing and identity, no credential. */
const AGENT_START_KEPT_ARGS: ReadonlySet<string> = new Set([
  "harness", "adapter", "model", "mode", "effort", "label", "cwd", "workspaceSlug", "role", "agent", "agentId", "presetId", "parentSessionId", "wait", "idempotencyKey",
])

/**
 * Arguments stored on a job (they land in `tool-jobs/<id>.json`): secret-looking keys and values
 * scrubbed, depth bounded. `command_execute` keeps its `command` and `cwd` only: its `args` and
 * `stdin` are replaced by a length marker, since they often carry credentials. `agent_start` keeps an
 * allowlist of identity fields (see `AGENT_START_KEPT_ARGS`) and names the rest.
 */
export function redactJobArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return v.replace(SECRET_VALUE, "[redacted]")
    if (v === null || typeof v !== "object") return v
    if (depth > 6) return "[nested too deep, not stored]"
    if (Array.isArray(v)) return v.map(x => walk(x, depth + 1))
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRET_KEY.test(k) ? "[redacted]" : walk(x, depth + 1)]),
    )
  }
  if (tool === "agent_start") {
    // An allowlist: only routing and identity scalars that hold no credential are kept (scrubbed
    // like any string), `prompt` / `promptAppend` become a length marker (the child holds them) and
    // every other field is listed by name only, so a field added later is never stored by default.
    const kept: Record<string, unknown> = {}
    const omitted: string[] = []
    for (const [k, v] of Object.entries(args)) {
      if (AGENT_START_KEPT_ARGS.has(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) kept[k] = walk(v, 1)
      else if ((k === "prompt" || k === "promptAppend") && typeof v === "string") kept[k] = `[${v.length} characters, not stored]`
      else if (v !== undefined) omitted.push(k)
    }
    return { ...kept, ...(omitted.length > 0 ? { omitted } : {}) }
  }
  const scrubbed = walk(args, 0) as Record<string, unknown>
  if (tool !== "command_execute") return scrubbed
  const { args: argv, stdin, ...rest } = scrubbed
  return {
    ...rest,
    ...(Array.isArray(argv) ? { args: `[${argv.length} arguments, not stored]` } : {}),
    ...(typeof args.stdin === "string" ? { stdin: `[${(args.stdin as string).length} characters, not stored]` } : {}),
  }
}

type LineageRegistry = { get(id: string): { parentSessionId?: string; continuedTo?: string } | undefined }

/** `continuedTo` hops followed at most, and never twice through one row. */
const SUCCESSOR_HOPS_MAX = 32

/** True when `sessionId` is reached from `predecessorId` by following `continuedTo`. A missing row ends the walk. */
export function isSuccessorOf(sessions: Pick<LineageRegistry, "get">, sessionId: string, predecessorId: string): boolean {
  const seen = new Set<string>([predecessorId])
  let cur = sessions.get(predecessorId)?.continuedTo
  for (let n = 0; cur !== undefined && n < SUCCESSOR_HOPS_MAX && !seen.has(cur); n++) {
    if (cur === sessionId) return true
    seen.add(cur)
    cur = sessions.get(cur)?.continuedTo
  }
  return false
}

/** The sessions registry as the wake predicate and the lineage walk read it. */
type WakeRegistry = Omit<DeliveryPortRegistry, "get"> & {
  /** The registry's retirement announcement (`cause: "continued"` carries the successor). */
  onSessionRetired?(listener: (ev: { sessionId: string; cause: string; continuedTo?: string }) => void): () => void
  get(id: string): { status?: string; awaitingInput?: boolean; awaitingQuestion?: unknown; kind?: string; parentSessionId?: string } | undefined
}

let stopActive: (() => void) | undefined
let activeSessions: WakeRegistry | undefined

/**
 * Can the daemon wake this caller with a prompt when its job settles? The report goes through
 * `enqueuePrompt`, whose `validateAgentTurn` accepts only a session row of kind `agent-cli` (an
 * idle or dead one is resumed). So: a row exists and its kind is `agent-cli`. Everything else (an
 * external row such as claude-desktop or `cc:<id>`, a terminal, a command, an unknown id) is
 * unwakeable: its calls stay synchronous. Evaluated at call time, not when the server is built.
 */
export function isWakeableCaller(sessions: Pick<WakeRegistry, "get"> | undefined, callerSessionId: string): boolean {
  return sessions?.get(callerSessionId)?.kind === "agent-cli"
}

/** Boot: delivery port, report batcher, kill hook, then the boot sweep. The registry is module
 *  scope, so a second start (another gateway in the same process) replaces the first. */
export function startToolJobs(
  sessions: WakeRegistry,
  events: DeliveryPortEvents & ToolJobKillEvents,
  timing: { windowMs?: number; retryMs?: number } = {},
): void {
  stopActive?.()
  activeSessions = sessions
  const port = createReportDeliveryPort(sessions, events)
  const batcher = createReportBatcher({
    port,
    ...timing,
    onError: (sessionId, err, jobs) =>
      console.warn(
        `[tool-jobs] could not deliver the report of ${jobs.map(j => j.id).join(", ")} to session ${sessionId}: ` +
          `${err instanceof Error ? err.message : String(err)}. The job stays readable with tool_job_get.`,
      ),
  })
  // Subscribe before the sweep so a job found running at boot is reported.
  const offSettle = toolJobRegistry.onSettle(job => batcher.add(job))
  const offKill = cancelJobsOnSessionKill(toolJobRegistry, events)
  // A killed session is not woken by reports still waiting in the batch.
  const offDrop = events.on("session:exited", ev => {
    if (ev.status === "killed" && !(ev.reason !== undefined && KEEP_JOBS_REASONS.has(ev.reason))) batcher.drop(ev.sessionId)
  })
  // A row superseded by a successor (restart, migrate, continue-fresh) hands its open jobs and its
  // waiting reports over, before any kill of the old row: the kill then finds nothing to cancel or
  // drop. Announced synchronously by `retireRow`, so a sandbox restart (old row never killed) is
  // covered too.
  const offHandOver = sessions.onSessionRetired?.(ev => {
    if (ev.cause !== "continued" || !ev.continuedTo || ev.continuedTo === ev.sessionId) return
    toolJobRegistry.moveCaller(ev.sessionId, ev.continuedTo, batcher.move(ev.sessionId, ev.continuedTo))
  })
  void refreshSettings()
  void toolJobRegistry.sweepAtBoot().catch(() => undefined)
  stopActive = () => {
    offSettle()
    offKill()
    offDrop()
    offHandOver?.()
    batcher.dispose()
    if (activeSessions === sessions) activeSessions = undefined
  }
}

/**
 * The `tools` config section, read without ever blocking a call: `get()` returns the last value at
 * once and, when it is older than `ttlMs`, refreshes it in the background (hot reload within about
 * a second). A failed or hung read leaves the previous value in place.
 */
export function cachedSettings(
  load: () => Promise<ToolDetachSettings | undefined>,
  ttlMs = 1_000,
  now: () => number = Date.now,
): { get: () => ToolDetachSettings | undefined; refresh: () => Promise<void> } {
  let at = -Infinity
  let value: ToolDetachSettings | undefined
  let inflight: Promise<void> | undefined
  const refresh = (): Promise<void> => {
    at = now()
    inflight ??= load().then(
      v => {
        value = v
        inflight = undefined
      },
      () => {
        inflight = undefined
      },
    )
    return inflight
  }
  return {
    get() {
      if (now() - at >= ttlMs) void refresh()
      return value
    },
    refresh,
  }
}

async function readSettings(): Promise<ToolDetachSettings | undefined> {
  const tools = (await loadConfig()).tools as { detach?: Record<string, DetachSetting>; detachDefault?: DetachSetting } | undefined
  if (!tools) return undefined
  return { ...(tools.detach ? { config: tools.detach } : {}), ...(tools.detachDefault ? { hostDefault: tools.detachDefault } : {}) }
}

const settingsCache = cachedSettings(readSettings)
const refreshSettings = settingsCache.refresh

/** The target a call really addresses, for the `tools.detach` keys of design 2.2. */
export function configTargetOf(tool: string, args: Record<string, unknown>): string | undefined {
  const exposed = exposedTargetOf(tool)
  if (exposed) return exposed
  if (tool === "mcp_imported_call" && typeof args.alias === "string" && typeof args.toolName === "string") {
    return `${args.alias}/${args.toolName}`
  }
  if (tool === "app_tool_call" && typeof args.appId === "string" && typeof args.tool === "string") {
    return `app:${args.appId}/${args.tool}`
  }
  return undefined
}

/** The slice of the import registry the UI check reads. */
export interface ImportedToolLister {
  listTools(alias: string): Promise<{ ok: true; tools: ReadonlyArray<{ name: string; _meta?: Record<string, unknown> }> } | { ok: false }>
}

/** `{alias, toolName}` of the imported tool a call reaches, or undefined: `mcp_imported_call`, or
 *  `app_tool_call` with an `imported:<alias>/<toolName>` id (the form `performAppToolCall` parses). */
export function importedTargetOf(tool: string, args: Record<string, unknown>): { alias: string; toolName: string } | undefined {
  if (tool === "mcp_imported_call" && typeof args.alias === "string" && typeof args.toolName === "string") {
    return { alias: args.alias, toolName: args.toolName }
  }
  if (tool === "app_tool_call" && typeof args.tool === "string" && args.tool.startsWith("imported:")) {
    const rest = args.tool.slice("imported:".length)
    const slash = rest.indexOf("/")
    if (slash > 0) return { alias: rest.slice(0, slash), toolName: rest.slice(slash + 1) }
  }
  return undefined
}

/** The call reaches an upstream (imported) server: a direct imported call, or an exposed app tool
 *  whose entry is `imported:<alias>/<tool>` (its target id is `app:<appId>/imported:<alias>/<tool>`).
 *  A local abort then does not prove the work stopped. So does a waiting `device_prompt`: its abort
 *  ends only the local poll, and the turn goes on on the host. */
export function isUpstreamCallOf(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "device_prompt" && args.wait === true) return true
  if (importedTargetOf(tool, args) !== undefined) return true
  const exposed = exposedTargetOf(tool)
  return exposed !== undefined && /^app:[^/]+\/imported:[^/]+\//.test(exposed)
}

/** An imported tool that lists `_meta.ui` returns a panel: its call stays synchronous. A lookup that
 *  hangs counts as "may return a panel" (3 s), so an unknown tool is never detached blind. */
export function importedToolHasUi(lister: ImportedToolLister, timeoutMs = 3_000) {
  return async (tool: string, args: Record<string, unknown>): Promise<boolean> => {
    const target = importedTargetOf(tool, args)
    if (!target) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<"timeout">(r => {
      timer = setTimeout(() => r("timeout"), timeoutMs)
      timer.unref?.()
    })
    try {
      const out = await Promise.race([lister.listTools(target.alias).catch(() => ({ ok: false as const })), timeout])
      if (out === "timeout") return true
      if (!out.ok) return false
      const ui = out.tools.find(t => t.name === target.toolName)?._meta?.ui
      return typeof ui === "object" && ui !== null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

export interface DetachServerOptions {
  /** The caller's deny grants: a mount that refuses `tool_job_get` never detaches. */
  grants?: readonly Grant[]
  /** Imported-tool lookup for the UI check. */
  imports?: ImportedToolLister
}

/** Put the detach wrapper on a request's server. No trusted caller: the server, unchanged. */
export function detachServer(server: McpServer, callerSessionId: string | undefined, opts: DetachServerOptions = {}): McpServer {
  if (!callerSessionId) return server
  return withToolDetach(server, {
    callerSessionId,
    registry: toolJobRegistry,
    resolve: resolveDetach,
    injectsArgument: tool => isBuiltinDetachTool(tool),
    wrapsUiTool: tool => isDetachRunTool(tool),
    waitAdapterOf,
    settings: settingsCache.get,
    isCallerWakeable: id => isWakeableCaller(activeSessions, id),
    jobToolsDenied: () => toolDenyRefusal(opts.grants, "tool_job_get", callerSessionId) !== undefined,
    ...(opts.imports ? { staysSynchronous: importedToolHasUi(opts.imports) } : {}),
    configTargetOf,
    isUpstreamCall: isUpstreamCallOf,
    redactArgs: redactJobArgs,
    labelOf: (tool, args) =>
      tool === "mcp_imported_call" && typeof args.alias === "string" && typeof args.toolName === "string"
        ? `${tool} ${args.alias}/${args.toolName}`
        : undefined,
  })
}

/** Register `tool_job_get`, `tool_job_list`, `tool_job_cancel` on a request's server. */
export function registerJobTools(server: McpServer, callerSessionId: string | undefined, sessions: LineageRegistry): void {
  registerToolJobTools(server, {
    registry: toolJobRegistry,
    ...(callerSessionId ? { callerSessionId } : {}),
    isSuccessor: (id, predecessor) => isSuccessorOf(sessions, id, predecessor),
    isDescendant: (id, ancestor) => {
      for (let cur = sessions.get(id)?.parentSessionId, n = 0; cur && n < 32; cur = sessions.get(cur)?.parentSessionId, n++) {
        if (cur === ancestor) return true
      }
      return false
    },
  })
}

/** The session-layer hooks `index.ts` hands to the registries that need to know about open jobs. */
export const toolJobs = {
  /** `waitingOnSources.listToolJobs`. */
  waiting: toolJobWaitingSource(toolJobRegistry),
  /** `holdsToolJob` of the sessions registry, the idle reaper and the task wake. */
  holds: holdsOpenToolJob(toolJobRegistry),
}
