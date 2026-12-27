/**
 * Detach resolution (docs/design/tool-call-detach.md, sections 2.2 and 6).
 * Pure: no I/O, no session state. The floor is data plus a predicate and is
 * evaluated before any other layer.
 */

import { parseTargetId, targetMatches } from "../permissions/target-id.js"
import {
  AFTER_MS_MAX,
  AFTER_MS_MIN,
  HOST_DETACH_DEFAULT,
  MAX_OPEN_TOOL_JOBS_PER_SESSION,
  type DetachFloorReason,
  type DetachMode,
  type DetachResolution,
  type DetachResolveInput,
  type DetachRunTool,
  type DetachSetting,
} from "./types.js"

/** Clamp a threshold to [AFTER_MS_MIN, AFTER_MS_MAX]. Non-finite: the host default's. */
export function clampAfterMs(value: number | undefined, fallback: number = HOST_DETACH_DEFAULT.afterMs): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback
  return Math.min(AFTER_MS_MAX, Math.max(AFTER_MS_MIN, Math.round(n)))
}

/** Native tools that are always synchronous, by bare name (floor of section 6). */
export const FLOOR_TOOL_NAMES: ReadonlySet<string> = new Set([
  "tool_job_get",
  "tool_job_list",
  "tool_job_cancel",
  "approval_consume",
  "permissions_respond",
])

/** Job-launcher tools that answer quickly with an id and must stay synchronous. */
export const FLOOR_JOB_SUBMIT_TOOL_NAMES: ReadonlySet<string> = new Set(["batch_submit"])

/** Native tools answered as an MCP task when the Tasks extension applies. */
export const TASK_TOOL_NAMES: ReadonlySet<string> = new Set(["agent_start", "agent_prompt"])

/** Bare tool name of a target id (`agentproto/x` gives `x`; others unchanged). */
function nativeName(targetId: string): string | undefined {
  const parsed = parseTargetId(targetId)
  return parsed?.space === "native" ? parsed.name : undefined
}

/**
 * The floor: a reason when the call must stay synchronous whatever any layer
 * says, else `undefined`. `job-cap` is included because it also forces a
 * synchronous call, but it is reported with the same shape.
 */
export function floorReason(input: DetachResolveInput): DetachFloorReason | undefined {
  if (input.callerSessionId === undefined || input.callerSessionId === "") return "no-caller"
  const native = nativeName(input.targetId)
  if (native !== undefined) {
    if (native.startsWith("tool_job_")) return "tool-job-tool"
    if (FLOOR_TOOL_NAMES.has(native)) return "approval-resolution"
    if (FLOOR_JOB_SUBMIT_TOOL_NAMES.has(native)) return "job-submit"
    if (input.answeredAsTask === true && TASK_TOOL_NAMES.has(native)) return "agent-task"
  }
  if (input.callerWakeable === false) return "unwakeable-caller"
  if (input.jobToolsAvailable === false) return "no-job-tools"
  if (input.inputRequired === true) return "input-required"
  if (input.hasUiResult === true) return "ui-resource"
  if (input.hasOutputSchema === true) return "output-schema"
  if ((input.openJobCount ?? 0) >= MAX_OPEN_TOOL_JOBS_PER_SESSION) return "job-cap"
  return undefined
}

/**
 * Built-in defaults: the long-work list, set to `auto` (design 7, item 1). Tools that already have
 * their own `wait` / `waitMs` / `*_status` contract or return a run id are NOT here (slice 1).
 */
export const BUILTIN_DETACH_NATIVE_TOOLS: readonly string[] = ["mcp_imported_call", "app_tool_call", "command_execute"]

/**
 * The wait family (design 5): tools converted to a subscription at the threshold, by bare name.
 * One line per tool, each with its own `afterMs` (the PR that registers the tool's adapter adds it).
 */
export const BUILTIN_DETACH_WAIT_TOOLS: Readonly<Record<string, DetachSetting>> = Object.freeze({
  approval_wait: { mode: "auto", afterMs: 10000 },
  session_monitor: { mode: "auto", afterMs: 10_000 },
  inbox_wait: { mode: "auto", afterMs: 10000 },
})

/**
 * The run family (design 2.2): tools that can wait for a run, by bare name. The built-in setting
 * applies only to a call for which `waits(args)` is true. A call that does not wait stays
 * synchronous (its fast answer carries an id the caller needs) unless the call itself asks.
 * Each tool's PR adds one entry.
 *
 * `conversation_run` and `jury_run` are plain jobs, with no wait adapter, on purpose: their `wait`
 * is an in-memory promise (nothing polls), and the run id is created inside the handler, so an
 * adapter could not find the run from the arguments (design 5.4).
 */
export const BUILTIN_DETACH_RUN_TOOLS: Readonly<Record<string, DetachRunTool>> = Object.freeze({
  // A plain job, no wait adapter (design 5.4): the handler holds only an in-memory promise on the
  // first turn, the session id is not known from the arguments, and the spawn core kills the child
  // when its first prompt is rejected, so releasing the handler would kill the work.
  // `waits` mirrors the handler (`input.wait && effectivePrompt`): `effectivePrompt` comes only from `prompt`
  // (a string, a content block or a block array), so any truthy `prompt` waits.
  agent_start: { setting: { mode: "auto" }, waits: args => args.wait === true && Boolean(args.prompt) },
  conversation_run: { setting: { mode: "auto" }, waits: args => args.wait === true },
  jury_run: { setting: { mode: "auto" }, waits: args => args.wait === true },
  device_prompt: { setting: { mode: "auto" }, waits: a => a.wait === true },
  app_run: { setting: { mode: "auto" }, waits: a => Array.isArray(a.sequence) && a.wait !== false },
})

/**
 * What `tool_job_cancel` tells the caller about a cancelled run tool, where the generic `stopped` value
 * alone would mislead: the local wait ended, but work started elsewhere goes on. By bare tool name; only
 * for a call that waited (the same predicate as the table).
 */
const RUN_TOOL_CANCEL_NOTES: Readonly<Record<string, string>> = Object.freeze({
  device_prompt:
    "Only the local wait stopped. Nothing was sent to the host: the prompt was already delivered and its turn goes on there. Read it with device_sessions.",
  app_run:
    "No further agent will be spawned. The session already running is left running: stop it with agent_kill (its id is in session_list) or app_stop with the run's appRunId (app_list shows it).",
})

/** The cancel note of a run tool call, or `undefined` (not a run tool, or the call did not wait). */
export function runToolCancelNote(
  tool: string,
  args: Record<string, unknown> = {},
  runTools: Readonly<Record<string, DetachRunTool>> = BUILTIN_DETACH_RUN_TOOLS,
): string | undefined {
  if (!Object.hasOwn(RUN_TOOL_CANCEL_NOTES, tool) || !Object.hasOwn(runTools, tool)) return undefined
  return runToolWaits(runTools[tool]!, args) ? RUN_TOOL_CANCEL_NOTES[tool] : undefined
}

/** True when `tool` (a bare native name) is in the run table. */
export function isDetachRunTool(tool: string, runTools: Readonly<Record<string, DetachRunTool>> = BUILTIN_DETACH_RUN_TOOLS): boolean {
  return Object.hasOwn(runTools, tool)
}

/** True when `tool` (a bare native name) is in a built-in table: it gets the optional `detach` argument. */
export function isBuiltinDetachTool(tool: string, runTools: Readonly<Record<string, DetachRunTool>> = BUILTIN_DETACH_RUN_TOOLS): boolean {
  return (
    BUILTIN_DETACH_NATIVE_TOOLS.includes(tool) || Object.hasOwn(BUILTIN_DETACH_WAIT_TOOLS, tool) || isDetachRunTool(tool, runTools)
  )
}

/** Built-in defaults by target-id pattern: exposed app tools (`app:<id>/<tool>`). */
export const BUILTIN_DETACH_PATTERNS: readonly string[] = ["app:*"]

const BUILTIN_SETTING: Readonly<DetachSetting> = Object.freeze({ mode: "auto" })

/** The predicate of a run tool; a throw counts as "does not wait". */
function runToolWaits(entry: DetachRunTool, args: Record<string, unknown>): boolean {
  try {
    return entry.waits(args) === true
  } catch {
    return false
  }
}

/** The built-in setting of a target, or `undefined` when it has none. */
export function builtinDetachSetting(
  targetId: string,
  args: Record<string, unknown> = {},
  runTools: Readonly<Record<string, DetachRunTool>> = BUILTIN_DETACH_RUN_TOOLS,
): DetachSetting | undefined {
  const native = nativeName(targetId)
  if (native !== undefined && Object.hasOwn(runTools, native)) {
    return runToolWaits(runTools[native]!, args) ? runTools[native]!.setting : undefined
  }
  if (native !== undefined && BUILTIN_DETACH_NATIVE_TOOLS.includes(native)) return BUILTIN_SETTING
  if (native !== undefined && Object.hasOwn(BUILTIN_DETACH_WAIT_TOOLS, native)) return BUILTIN_DETACH_WAIT_TOOLS[native]
  if (BUILTIN_DETACH_PATTERNS.some(p => targetMatches(p, targetId))) return BUILTIN_SETTING
  return undefined
}

/** True when `mode` is a known detach mode. */
export function isDetachMode(value: unknown): value is DetachMode {
  return value === "auto" || value === "never" || value === "always"
}

/**
 * The `tools.detach` entry of a target: the exact id wins, else the longest
 * matching trailing-`*` prefix.
 */
export function configDetachSetting(
  config: Readonly<Record<string, DetachSetting>> | undefined,
  targetId: string,
): DetachSetting | undefined {
  if (!config) return undefined
  const exact = config[targetId]
  if (exact && isDetachMode(exact.mode)) return exact
  let best: DetachSetting | undefined
  let bestLen = -1
  for (const [pattern, setting] of Object.entries(config)) {
    if (!pattern.endsWith("*") || !isDetachMode(setting?.mode)) continue
    if (targetMatches(pattern, targetId) && pattern.length > bestLen) {
      best = setting
      bestLen = pattern.length
    }
  }
  return best
}

function finish(mode: DetachMode, afterMs: number | undefined, fallback: number, layer: DetachResolution["layer"]): DetachResolution {
  if (mode === "never") return { mode, afterMs: clampAfterMs(afterMs, fallback), layer }
  return { mode, afterMs: mode === "always" ? 0 : clampAfterMs(afterMs, fallback), layer }
}

/**
 * Resolve the detach mode of one call. Order: floor, call argument,
 * `_meta`, session, `tools.detach`, built-in defaults, host default. A layer
 * that gives only a mode inherits `afterMs` from the next layer that has one.
 */
export function resolveDetach(
  input: DetachResolveInput,
  runTools: Readonly<Record<string, DetachRunTool>> = BUILTIN_DETACH_RUN_TOOLS,
): DetachResolution {
  const reason = floorReason(input)
  if (reason !== undefined) {
    return { mode: "never", afterMs: clampAfterMs(undefined), layer: "floor", reason }
  }

  const host: DetachSetting = input.hostDefault && isDetachMode(input.hostDefault.mode) ? input.hostDefault : HOST_DETACH_DEFAULT
  const hostAfter = clampAfterMs(host.afterMs)
  const session = input.session && isDetachMode(input.session.mode) ? input.session : undefined
  const cfg =
    (input.configTargetId !== undefined ? configDetachSetting(input.config, input.configTargetId) : undefined) ??
    configDetachSetting(input.config, input.targetId)
  const args = input.args ?? {}
  const builtin =
    (input.configTargetId !== undefined ? builtinDetachSetting(input.configTargetId, args, runTools) : undefined) ??
    builtinDetachSetting(input.targetId, args, runTools)
  // The run table matches native names only: `configTargetId` is set only for exposed app tools and
  // imported calls, so it never applies to a run tool.
  const runNative = nativeName(input.targetId)
  // A run tool whose call does not wait keeps its fast answer (it carries an id): synchronous
  // unless the call itself asks, whatever the session, config or host default says.
  const runNoWait =
    runNative !== undefined && Object.hasOwn(runTools, runNative) && !runToolWaits(runTools[runNative]!, args)
  const meta: DetachSetting | undefined =
    typeof input.meta === "string"
      ? isDetachMode(input.meta) ? { mode: input.meta } : undefined
      : input.meta && isDetachMode(input.meta.mode) ? input.meta : undefined

  // `afterMs` of a mode-only layer: the first lower layer that carries one.
  const afterFrom = (...settings: Array<DetachSetting | undefined>): number | undefined =>
    settings.find(s => s?.afterMs !== undefined)?.afterMs

  if (isDetachMode(input.callArg)) {
    return finish(input.callArg, afterFrom(meta, session, cfg, builtin, host), hostAfter, "call")
  }
  if (meta) return finish(meta.mode, afterFrom(meta, session, cfg, builtin, host), hostAfter, "meta")
  if (runNoWait) return { mode: "never", afterMs: hostAfter, layer: "run-no-wait" }
  if (session) return finish(session.mode, afterFrom(session, cfg, builtin, host), hostAfter, "session")
  if (cfg) return finish(cfg.mode, afterFrom(cfg, builtin, host), hostAfter, "config")
  if (builtin) return finish(builtin.mode, afterFrom(builtin, host), hostAfter, "builtin")
  return finish(host.mode, host.afterMs, hostAfter, "host")
}
