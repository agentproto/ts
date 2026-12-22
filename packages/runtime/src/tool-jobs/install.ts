/**
 * Wiring of the tool-call detach feature for `index.ts`
 * (docs/design/tool-call-detach.md, sections 3 and 4): one call at boot, one per
 * MCP request. Keeps the daemon entry point to a couple of lines.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { loadConfig } from "../config/config.js"
import { BUILTIN_DETACH_NATIVE_TOOLS, resolveDetach } from "./detach-config.js"
import { createReportDeliveryPort, type DeliveryPortEvents, type DeliveryPortRegistry } from "./delivery-port.js"
import { exposedTargetOf } from "./exposed-targets.js"
import { toolJobRegistry } from "./registry.js"
import { createReportBatcher } from "./report.js"
import { cancelJobsOnSessionKill, holdsOpenToolJob, toolJobWaitingSource, type ToolJobKillEvents } from "./session-state.js"
import { registerToolJobTools } from "./tools.js"
import type { DetachSetting } from "./types.js"
import { withToolDetach, type ToolDetachSettings } from "./with-tool-detach.js"

const SECRET_KEY = /token|secret|password|passwd|api[-_]?key|authorization|credential|cookie/i

/** Arguments stored on a job: secret-looking keys scrubbed, depth bounded. */
export function redactJobArgs(_tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 6 || v === null || typeof v !== "object") return v
    if (Array.isArray(v)) return v.map(x => walk(x, depth + 1))
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRET_KEY.test(k) ? "[redacted]" : walk(x, depth + 1)]),
    )
  }
  return walk(args, 0) as Record<string, unknown>
}

type LineageRegistry = { get(id: string): { parentSessionId?: string } | undefined }

let stopActive: (() => void) | undefined

/** Boot: delivery port, report batcher, kill hook, then the boot sweep. The registry is module
 *  scope, so a second start (another gateway in the same process) replaces the first. */
export function startToolJobs(sessions: DeliveryPortRegistry, events: DeliveryPortEvents & ToolJobKillEvents): void {
  stopActive?.()
  const port = createReportDeliveryPort(sessions, events)
  const batcher = createReportBatcher({ port })
  // Subscribe before the sweep so a job found running at boot is reported.
  const offSettle = toolJobRegistry.onSettle(job => batcher.add(job))
  const offKill = cancelJobsOnSessionKill(toolJobRegistry, events)
  void toolJobRegistry.sweepAtBoot().catch(() => undefined)
  stopActive = () => {
    offSettle()
    offKill()
    batcher.dispose()
  }
}

/** Re-read the `tools` config section at most once per `ttlMs` (hot reload within about a second). */
export function cachedSettings(
  load: () => Promise<ToolDetachSettings | undefined>,
  ttlMs = 1_000,
  now: () => number = Date.now,
): () => Promise<ToolDetachSettings | undefined> {
  let at = -Infinity
  let value: Promise<ToolDetachSettings | undefined> | undefined
  return () => {
    const t = now()
    if (!value || t - at >= ttlMs) {
      at = t
      value = load().catch(() => undefined)
    }
    return value
  }
}

async function readSettings(): Promise<ToolDetachSettings | undefined> {
  const tools = (await loadConfig()).tools as { detach?: Record<string, DetachSetting>; detachDefault?: DetachSetting } | undefined
  if (!tools) return undefined
  return { ...(tools.detach ? { config: tools.detach } : {}), ...(tools.detachDefault ? { hostDefault: tools.detachDefault } : {}) }
}

const loadSettings = cachedSettings(readSettings)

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

/** Put the detach wrapper on a request's server. No trusted caller: the server, unchanged. */
export function detachServer(server: McpServer, callerSessionId: string | undefined): McpServer {
  if (!callerSessionId) return server
  return withToolDetach(server, {
    callerSessionId,
    registry: toolJobRegistry,
    resolve: resolveDetach,
    injectsArgument: tool => BUILTIN_DETACH_NATIVE_TOOLS.includes(tool),
    loadSettings,
    configTargetOf,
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
