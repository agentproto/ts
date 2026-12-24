/**
 * Bridges AIP-15 WORKFLOW.md `tool` steps to the daemon's ONE tool
 * surface — `dispatchTool`, the same in-process McpServer dispatch the
 * AIP-41 routine registrar (`routine-registrar.ts`) and the cron
 * scheduler (`cron-scheduler.ts`) already use for `kind:"tool"` actions.
 *
 * `compileWorkflow` (`@agentproto/workflow-runtime`) needs a `tools`
 * lookup (id → `ToolHandle`) and `candidates` (`DriverHandle[]`) to
 * resolve every `tool` step — see `compileWorkflow`'s `no tool
 * registered for '<id>'` error. Before this file, the daemon compiled
 * every WORKFLOW.md with `{ tools: {}, candidates: [] }`, so that error
 * fired for ANY `tool` step; only agent-step workflows ran.
 *
 * Rather than hand-author a typed `ToolHandle`/`DriverHandle` pair per
 * daemon tool (worktree_gc, command_execute, agent_start, …), this scans
 * the workflow's own step graph for the tool ids it actually references
 * and synthesizes passthrough contracts for exactly those — no schema
 * validation beyond what the dispatched daemon tool already does itself,
 * and no second dispatch path: every synthesized driver body ends in the
 * same `dispatchTool(name, inputs)` call as the routine/cron bridge.
 */

import type { RunLauncher } from "@agentproto/run"
import { withRunApp, withRunLaunchers, type ContextLauncher } from "../orchestration/run-launchers-context.js"
import { normalizeToolId, type DriverHandle, type ExecuteFn } from "@agentproto/driver"
import { type DeclaredContract } from "./guarded-call/declared-contract.js"
import type { ToolHandle } from "@agentproto/tool"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { CompileWorkflowOptions } from "@agentproto/workflow-runtime"

export type DispatchTool = (
  name: string,
  inputs: Record<string, unknown>,
) => Promise<unknown>

type AnyStep = WorkflowHandle["steps"][number]

/** Recursively collect every `tool` step's normalized tool id in the step graph. */
function collectToolIds(steps: readonly AnyStep[], out: Set<string>): void {
  for (const step of steps) {
    switch (step.kind) {
      case "tool": {
        const ref = typeof step.tool === "string" ? step.tool : step.tool.entry
        out.add(normalizeToolId(ref))
        break
      }
      case "map":
      case "loop":
        collectToolIds(step.steps, out)
        break
      case "parallel":
        for (const branch of step.branches) collectToolIds(branch.steps, out)
        break
      default:
        break
    }
  }
}

/**
 * The tool ids a workflow's steps reference, split by need: `required` has at
 * least one step that is not `optional`; `optionalOnly` is referenced only by
 * `optional` steps. An id a required step also cites is never optional-only.
 */
export function toolIdsByNeed(handle: WorkflowHandle): { required: Set<string>; optionalOnly: Set<string> } {
  const required = new Set<string>()
  const optional = new Set<string>()
  const walk = (steps: readonly AnyStep[]): void => {
    for (const step of steps) {
      if (step.kind === "tool") {
        const id = normalizeToolId(typeof step.tool === "string" ? step.tool : step.tool.entry)
        ;(step.optional === true ? optional : required).add(id)
      } else if (step.kind === "map" || step.kind === "loop") walk(step.steps)
      else if (step.kind === "parallel") for (const branch of step.branches) walk(branch.steps)
    }
  }
  walk(handle.steps)
  walk((handle as { finally?: readonly AnyStep[] }).finally ?? [])
  return { required, optionalOnly: new Set([...optional].filter(id => !required.has(id))) }
}

/** A no-schema contract: the dispatched daemon tool validates its own input/output. */
function passthroughToolHandle(id: string, declared?: DeclaredContract): ToolHandle {
  return {
    id,
    name: id,
    description: `Daemon tool '${id}', dispatched via the routine/cron dispatchTool bridge.`,
    mutates: [],
    requires: { network: [], secrets: [], tools: [] },
    approval: "auto",
    riskLevel: 0,
    // What the tool declares replaces the blanket contract above; a tool with no declaration keeps it.
    ...declared?.fields,
    costClass: "trivial",
    timeoutMs: 30_000,
    tags: [],
    metadata: {},
    idempotent: false,
    driverConstraints: { forbid: [], requireKind: [] },
  }
}

/**
 * Unwrap the MCP `CallToolResult` shape `dispatchTool` returns (an
 * in-process call into a registered `server.tool(...)` handler) into a
 * plain value a later step's `$steps.<id>.*` ref can dot into. Mirrors
 * `cron-scheduler.ts`'s `summarizeToolResult`, but keeps the parsed value
 * instead of collapsing it to an ok/summary pair.
 */
function unwrapDispatchResult(result: unknown): unknown {
  if (!result || typeof result !== "object" || !("content" in result)) return result
  const r = result as { content?: Array<{ text?: string }>; isError?: boolean }
  const text = (r.content ?? []).map(c => c.text ?? "").join("\n").trim()
  if (r.isError) throw new Error(text || "tool call failed")
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * Build `compileWorkflow`'s `{ tools, candidates }` for one `WorkflowHandle`,
 * covering exactly the tool ids its steps reference (nested inside `map` /
 * `loop` / `parallel` bodies too). Empty when the workflow has no `tool`
 * steps, so agent-step-only workflows compile exactly as before.
 */
export function createDaemonToolRegistry(
  handle: WorkflowHandle,
  dispatchTool: DispatchTool,
  /** Judges a step for the sessions that started the run: a reason to refuse it, or undefined. */
  refuse?: (tool: string, args: Record<string, unknown>) => Promise<string | undefined>,
  /** The sessions behind the run: they follow the call into what the tool itself does (see run-launchers-context). */
  launchers?: readonly RunLauncher[],
  /** Brings the refusals of each session up to date; read each time a gate asks, so a refusal added while the step waits is seen. */
  refresh?: (launchers: readonly RunLauncher[]) => ContextLauncher[],
  /** The installed app that owns this workflow file, worked out by the daemon: the app a step's `app_call` comes from. */
  runApp?: string,
  /** What a tool declares (see declared-contract.ts), and how a step on an `approve` app tool asks before it runs. */
  declaration?: {
    of: (id: string) => DeclaredContract | undefined
    authorize: (tool: ToolHandle, appId: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<void>
  },
): CompileWorkflowOptions {
  const toolIds = new Set<string>()
  collectToolIds(handle.steps, toolIds)
  // An entry-authored `finally` block (cleanup that always runs) dispatches
  // tools too.
  const finallySteps = (handle as { finally?: readonly AnyStep[] }).finally
  if (finallySteps) collectToolIds(finallySteps, toolIds)

  const tools: Record<string, ToolHandle> = {}
  const execute: Record<string, ExecuteFn> = {}
  for (const id of toolIds) {
    const declared = declaration?.of(id)
    const toolHandle = passthroughToolHandle(id, declared)
    tools[id] = toolHandle
    execute[id] = async ({ input, signal }) => {
      const args = (input ?? {}) as Record<string, unknown>
      const refusal = await refuse?.(id, args)
      if (refusal !== undefined) throw new Error(refusal)
      const launched = launchers !== undefined && refresh !== undefined ? () => refresh(launchers) : launchers
      // An app tool declared `access: approve` asks through the approval path before it runs, for the sessions behind the run.
      if (declared?.access === "approve" && declared.appId !== undefined) await withRunLaunchers(launched, () => declaration!.authorize(toolHandle, declared.appId!, args, signal))
      return unwrapDispatchResult(await withRunLaunchers(launched, () => withRunApp(runApp, () => dispatchTool(id, args))))
    }
  }

  if (toolIds.size === 0) return { tools, candidates: [] }

  const daemonDriver: DriverHandle = {
    id: "daemon-tool-dispatch",
    name: "Daemon tool dispatch",
    description:
      "Catch-all AIP-30 provider routing every referenced WORKFLOW.md tool step through the daemon's dispatchTool.",
    kind: "builtin",
    implements: [...toolIds].map(id => ({ tool: id, version: "*" })),
    execute,
    install: [],
    network: { egress: [], ingress: [] },
    region: ["global"],
    policyTags: [],
    tags: [],
    metadata: {},
  }

  return { tools, candidates: [daemonDriver] }
}

/** The subset of `loadAppBundledTools`'s (`@agentproto/app`) result
 *  `createDaemonToolRegistry` needs to merge with — a `tools` map keyed by
 *  id, matching {@link CompileWorkflowOptions.tools}'s shape. */
export interface AppToolRegistry {
  readonly tools: Record<string, ToolHandle>
  readonly candidates: readonly DriverHandle[]
}

/**
 * Merge an app-bundled tool/driver registry (BRIEF-D) into the daemon
 * passthrough registry `createDaemonToolRegistry` builds for a workflow.
 *
 * An app tool id wins over a daemon passthrough tool of the same id: the
 * app's real `ToolHandle` (with its declared input/output schema) replaces
 * the schema-less passthrough in `tools`, and the id is stripped out of the
 * catch-all `daemon-tool-dispatch` driver's `implements`/`execute` so the
 * AIP-30 resolver never sees two candidates for it — `onOverride` fires
 * once per overridden id so the caller can log it (see BRIEF-D item 2:
 * "an app tool id wins ... log it").
 */
export function mergeAppAndDaemonToolRegistry(
  daemon: CompileWorkflowOptions,
  app: AppToolRegistry | undefined,
  opts?: { onOverride?: (toolId: string) => void },
): Pick<CompileWorkflowOptions, "tools" | "candidates"> {
  const daemonTools = daemon.tools as Record<string, ToolHandle>
  if (!app || Object.keys(app.tools).length === 0) {
    return { tools: daemonTools, candidates: daemon.candidates }
  }

  const appToolIds = new Set(Object.keys(app.tools))
  for (const id of appToolIds) {
    if (id in daemonTools) opts?.onOverride?.(id)
  }
  const tools: Record<string, ToolHandle> = { ...daemonTools, ...app.tools }

  const daemonCandidates: DriverHandle[] = []
  for (const driver of daemon.candidates) {
    const keptImplements = driver.implements.filter(e => !appToolIds.has(normalizeToolId(e.tool)))
    if (keptImplements.length === 0) continue
    if (keptImplements.length === driver.implements.length) {
      daemonCandidates.push(driver)
      continue
    }
    const keptExecute: Record<string, ExecuteFn> = {}
    for (const entry of keptImplements) {
      const id = normalizeToolId(entry.tool)
      keptExecute[id] = driver.execute[id]!
    }
    daemonCandidates.push({ ...driver, implements: keptImplements, execute: keptExecute })
  }

  return { tools, candidates: [...app.candidates, ...daemonCandidates] }
}
