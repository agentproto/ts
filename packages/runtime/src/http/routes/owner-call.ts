/**
 * What happens to a tool call that carries an owner session key, once the key has been checked in full (AIP-53, owner opening, rules 7 to 11).
 *
 * The decision is `apps/owner-opening/decide.ts`. A call it opens runs through the SAME path as a page call (`performAppToolCall`, with the same
 * action gate); the key adds no right. Three things differ on purpose: no session is named and no human approval can be asked (a call that
 * needs one is refused), the app tool is judged for `owner-opening:<account>` (never the operator), and the call is bounded in time and in size.
 * Every closed call is answered with the one stable code `host_only` and nothing that names another app.
 */

import { isSameApp, resolveInstalledAppId } from "@agentproto/apps"

import { decideCrossAppCall } from "../../apps/cross-app/decide.js"
import { journalCrossAppCall } from "../../apps/cross-app/journal.js"
import { decideOwnerCrossAppTool, decideOwnerTool, type OwnerDecision } from "../../apps/owner-opening/decide.js"
import { ownerAppFacts } from "../../apps/owner-opening/facts.js"
import type { OwnerOpening } from "../../apps/owner-opening/service.js"
import type { AppRegistry } from "../../apps/registry.js"
import { performAppToolCall, type AppToolCallDeps } from "../../apps/tools.js"
import { resolveExposedToolsMode } from "../../tools/exposed-tools-policy.js"

/** The longest a call made with a key may run, and the largest answer it may return. */
export const OWNER_CALL_TIMEOUT_MS = 60_000
export const OWNER_CALL_MAX_RESULT_BYTES = 2 * 1024 * 1024

export type OwnerCallOutcome =
  | { kind: "answer"; status: number; body: unknown }
  | { kind: "closed"; reason: string; tool: string }

export interface OwnerCall {
  appRegistry: AppRegistry
  deps: AppToolCallDeps | undefined
  svc: OwnerOpening
  /** The app of the route (the app the key was issued for), as the registry names it. */
  appId: string
  telegramUserId: string
  tool: string
  args: Record<string, unknown>
  /** `?crossApp=<target>` of the request, when the page named another app. */
  crossApp: string | null
  timeoutMs?: number
}

/** The deps of the call: the host's, with every way of naming a caller, a session or a human removed. */
function callDepsFor(call: OwnerCall, signal: AbortSignal, exposedToolsMode: AppToolCallDeps["exposedToolsMode"]): AppToolCallDeps {
  const base: AppToolCallDeps = call.deps ?? {}
  const { caller: _c, approvals: _a, toolApprovalPolicy: _p, pageCall: _pc, toolLists: _t, exposedToolsMode: _m, unidentifiedCaller: _u, ...rest } = base
  return { ...rest, signal, unidentifiedCaller: `owner-opening:${call.telegramUserId}`, ...(exposedToolsMode !== undefined ? { exposedToolsMode } : {}) }
}

async function decide(call: OwnerCall): Promise<{ decision: OwnerDecision; targetId: string } | { closed: string }> {
  const origin = call.appRegistry.getApp(call.appId)
  if (origin === undefined) return { closed: "app_unknown" }
  if (call.crossApp === null || call.crossApp === "") {
    return { decision: decideOwnerTool(await ownerAppFacts(origin), call.tool, call.args), targetId: call.appId }
  }
  // Another app, through `ui.crossApp` (rule 10): the target is judged on its own, by the same withdrawal checks as the key's app.
  const named = resolveInstalledAppId(call.appRegistry, call.crossApp) ?? call.crossApp
  if (isSameApp(named, call.appId)) return { closed: "cross_app_same_app" }
  const access = await call.svc.checkTargetApp(call.telegramUserId, named)
  if (!access.ok) return { closed: "cross_app_target_refused" }
  const shared = decideCrossAppCall(call.appRegistry, call.appId, access.appId, call.tool)
  if (!shared.ok) {
    journalCrossAppCall({ originRouteApp: call.appId, targetApp: access.appId, tool: call.tool, result: `refused:${shared.code}` })
    return { closed: `cross_app_${shared.code}` }
  }
  if (shared.access !== "read") return { closed: "cross_app_write" }
  const target = call.appRegistry.getApp(access.appId)
  if (target === undefined) return { closed: "cross_app_target_refused" }
  return { decision: decideOwnerCrossAppTool(await ownerAppFacts(target), call.tool, call.args), targetId: access.appId }
}

/** Decides and, when the call is open, runs it. */
export async function runOwnerCall(call: OwnerCall): Promise<OwnerCallOutcome> {
  const decided = await decide(call)
  if ("closed" in decided) return { kind: "closed", reason: decided.closed, tool: call.tool }
  const { decision, targetId } = decided
  if (!decision.open) return { kind: "closed", reason: `closed_${decision.reason}`, tool: call.tool }
  const cross = targetId !== call.appId
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), call.timeoutMs ?? OWNER_CALL_TIMEOUT_MS)
  timer.unref?.()
  try {
    const mode = cross ? await resolveExposedToolsMode() : undefined
    const run = performAppToolCall(call.appRegistry, { appId: targetId, tool: decision.tool, args: decision.args }, callDepsFor(call, abort.signal, mode))
    const timedOut = new Promise<"timeout">(resolve => abort.signal.addEventListener("abort", () => resolve("timeout"), { once: true }))
    const result = await Promise.race([run, timedOut])
    if (result === "timeout") {
      // The call is told to stop; whatever it answers later is dropped.
      run.catch(() => undefined)
      return { kind: "answer", status: 504, body: { ok: false, error: "call_timeout" } }
    }
    if (cross) journalCrossAppCall({ originRouteApp: call.appId, targetApp: targetId, tool: decision.tool, result: (result as { isError?: boolean }).isError === true ? "error" : "ok" })
    if (JSON.stringify(result).length > OWNER_CALL_MAX_RESULT_BYTES) return { kind: "answer", status: 502, body: { ok: false, error: "result_too_large" } }
    return { kind: "answer", status: 200, body: result }
  } finally {
    clearTimeout(timer)
  }
}
