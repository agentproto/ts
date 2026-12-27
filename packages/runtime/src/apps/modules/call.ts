/**
 * Calling a module through a role (AIP-53, "Calling a module through a role").
 *
 * `resolveModuleRole` is the part both callers share: the host is the caller's own app, the module is bound to it, every
 * check of "What the host checks" runs again on this call, and only the entry the module named for the role is reachable.
 * `performModuleRoleCall` then runs that entry as a normal call, through ports the surface supplies, because what makes a
 * call normal differs by surface (a host agent is judged by its session's lists and opt-ins, a host page by the page route).
 */

import { isSameApp } from "@agentproto/apps"
import type { AppExposedTool, AppModuleSlot, AppModuleSlotRole } from "@agentproto/app"
import type { WorkflowRunner } from "../../orchestration/workflow-runner.js"
import { runProviderWorkflow, type RunCallResult } from "../app-call/run.js"
import type { AppRegistry, InstalledApp } from "../registry.js"
import { evaluateBinding, modulesBoundTo, type FilledRole, type ModuleBindingState } from "./binding.js"

export type ModuleCallErrorCode =
  | "caller-not-installed"
  | "module-not-installed"
  | "not-bound"
  | "binding-refused"
  | "role-undeclared"
  | "role-not-filled"
  | "no-module"
  | "ambiguous-module"
  | "write-not-opened-to-page"
  | "host-too-old"
  | "data-unavailable"
  | "not-enabled"
  | "workflow-failed"
  | "workflow-not-exposed"

export type ResolvedRole =
  | {
      readonly ok: true
      readonly host: InstalledApp
      readonly module: InstalledApp
      readonly slot: AppModuleSlot
      readonly role: AppModuleSlotRole
      readonly fill: FilledRole
    }
  | { readonly ok: false; readonly code: ModuleCallErrorCode; readonly error: string }

const fail = (code: ModuleCallErrorCode, error: string): { ok: false; code: ModuleCallErrorCode; error: string } => ({ ok: false, code, error })

export interface ResolveRoleInput {
  /** The caller's own app: the host. */
  readonly hostId: string
  /** The module. Omitted (a page call): the one bound module of the slot. */
  readonly moduleId?: string
  readonly slot: string
  readonly role: string
}

export async function resolveModuleRole(registry: AppRegistry, input: ResolveRoleInput, label: string): Promise<ResolvedRole> {
  const host = registry.getApp(input.hostId)
  if (!host) return fail("caller-not-installed", `${label}: caller app "${input.hostId}" is not installed.`)
  let module: InstalledApp
  // The binding state discovery already computed, reused below so one call evaluates a binding once.
  let discovered: ModuleBindingState | undefined
  if (input.moduleId !== undefined) {
    const found = registry.getApp(input.moduleId)
    if (!found) return fail("module-not-installed", `${label}: module app "${input.moduleId}" is not installed.`)
    module = found
  } else {
    const bound: { module: InstalledApp; state: ModuleBindingState }[] = []
    const refused: string[] = []
    for (const candidate of modulesBoundTo(registry, host.appId, input.slot)) {
      const state = await evaluateBinding(registry, candidate.module, candidate.binding)
      if (state.bound) bound.push({ module: candidate.module, state })
      else refused.push(`"${candidate.module.appId}" (${state.reason}): ${state.detail}`)
    }
    if (bound.length === 0) {
      return refused.length === 0
        ? fail("no-module", `${label}: no module is bound to slot "${input.slot}" of "${host.appId}".`)
        : fail("binding-refused", `${label}: no module is bound to slot "${input.slot}" of "${host.appId}": ${refused.join("; ")}`)
    }
    if (bound.length > 1) {
      return fail("ambiguous-module", `${label}: ${bound.length} modules are bound to slot "${input.slot}" of "${host.appId}" (${bound.map(b => b.module.appId).join(", ")}); name the module.`)
    }
    module = bound[0]!.module
    discovered = bound[0]!.state
  }
  // The call reaches only modules bound to the caller's own app, for the slot it names.
  const binding = module.moduleOf?.find(b => b.slot === input.slot && isSameApp(b.app, host.appId))
  if (!binding) return fail("not-bound", `${label}: "${module.appId}" declares no binding to slot "${input.slot}" of "${host.appId}".`)
  const state = discovered ?? await evaluateBinding(registry, module, binding)
  if (!state.bound) return fail("binding-refused", `${label}: "${module.appId}" is not bound to slot "${input.slot}" of "${host.appId}" (${state.reason}): ${state.detail}`)
  const role = state.slot.roles[input.role]
  if (role === undefined) return fail("role-undeclared", `${label}: slot "${input.slot}" declares no role "${input.role}".`)
  const fill = state.roles.get(input.role)
  if (fill === undefined) return fail("role-not-filled", `${label}: "${module.appId}" does not fill role "${input.role}" of slot "${input.slot}".`)
  return { ok: true, host: state.host, module, slot: state.slot, role, fill }
}

export type ModuleToolPort = (module: InstalledApp, entry: AppExposedTool, args: Record<string, unknown>) => Promise<unknown>

export interface ModuleCallPorts {
  readonly runner?: WorkflowRunner
  /** Why the module cannot run on this host (`requires.agentproto`, data availability), or undefined. */
  readonly guard: (module: InstalledApp) => Promise<{ code: "host-too-old" | "data-unavailable"; message: string } | undefined>
  /** Runs the tool entry the role names, as a normal call of the surface. */
  readonly callTool: ModuleToolPort
  /** The caller, as a workflow run records it. */
  readonly callerApp?: { readonly appId: string; readonly proved: boolean }
  readonly log: (line: string) => void
}

export type ModuleCallOutcome =
  | { readonly ok: false; readonly code: ModuleCallErrorCode; readonly error: string }
  | { readonly ok: true; readonly kind: "tool"; readonly result: unknown }
  | { readonly ok: true; readonly kind: "workflow"; readonly run: Extract<RunCallResult, { ok: true }> }

export async function performModuleRoleCall(
  resolved: Extract<ResolvedRole, { ok: true }>,
  call: { readonly input?: unknown; readonly wait?: boolean; readonly timeoutMs?: number },
  ports: ModuleCallPorts,
  label: string,
): Promise<ModuleCallOutcome> {
  const { module, fill } = resolved
  const problem = await ports.guard(module)
  if (problem !== undefined) return fail(problem.code, `${label}: ${problem.message}`)
  if (fill.kind === "tool") {
    const args = typeof call.input === "object" && call.input !== null && !Array.isArray(call.input) ? (call.input as Record<string, unknown>) : {}
    return { ok: true, kind: "tool", result: await ports.callTool(module, fill.entry, args) }
  }
  if (!ports.runner) return fail("not-enabled", `${label} is not enabled: the daemon was started without a workflow runner.`)
  const started = Date.now()
  const run = await runProviderWorkflow({
    runner: ports.runner,
    provider: module,
    workflow: fill.id,
    input: call.input,
    label,
    ...(ports.callerApp ? { callerApp: ports.callerApp } : {}),
    ...(call.wait !== undefined ? { wait: call.wait } : {}),
    ...(call.timeoutMs !== undefined ? { timeoutMs: call.timeoutMs } : {}),
    log: (durationMs, ok) => ports.log(`${label}: host=${resolved.host.appId} module=${module.appId} slot=${resolved.slot.id} role=${fill.id} durationMs=${durationMs || Date.now() - started} ok=${ok}`),
  })
  return run.ok ? { ok: true, kind: "workflow", run } : fail(run.errorCode, run.error)
}
