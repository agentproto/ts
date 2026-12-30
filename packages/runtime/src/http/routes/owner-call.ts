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
import { decideOwnerCrossAppTool, decideOwnerTool, type OwnerAppFacts, type OwnerDecision } from "../../apps/owner-opening/decide.js"
import { importAliasOwner, ownerAppFacts } from "../../apps/owner-opening/facts.js"
import { projectOwnerResult, scrubUrlsIn } from "../../apps/owner-opening/project.js"
import { redactOwnerResult } from "../../apps/owner-opening/redact.js"
import { OWNER_DATA_PLANE_TOOLS } from "../../apps/owner-opening/closed-set.js"
import { ownAppProblem } from "../../apps/owner-opening/own-app.js"
import { ownerHostToolRefusal } from "../../apps/owner-opening/host-gate.js"
import type { OwnerOpening } from "../../apps/owner-opening/service.js"
import type { AppRegistry } from "../../apps/registry.js"
import { performAppToolCall, type AppToolCallDeps } from "../../apps/tools.js"
import type { DoorAudit } from "../../apps/owner-opening/access-door.js"
import { loadImportedMcps, type ImportedMcpsConfig } from "../../mcp/imports.js"
import { resolveExposedToolsMode } from "../../tools/exposed-tools-policy.js"

/** The longest a call made with a key may run, and the largest answer it may return. */
export const OWNER_CALL_TIMEOUT_MS = 60_000
export const OWNER_CALL_MAX_RESULT_BYTES = 2 * 1024 * 1024

export type OwnerCallOutcome =
  | { kind: "answer"; status: number; body: unknown }
  | { kind: "busy" }
  | { kind: "closed"; reason: string; tool: string; access?: DoorAudit }

export interface OwnerCall {
  appRegistry: AppRegistry
  deps: AppToolCallDeps | undefined
  svc: OwnerOpening
  /** The app of the route (the app the key was issued for), as the registry names it. */
  appId: string
  telegramUserId: string
  tool: string
  args: Record<string, unknown>
  /** The key check saw the host's own button (`checkKey`): without it no imported tool is read from the agreement. */
  fromButton: boolean
  /** The session key of the request: the key of the slots of calls running at once. */
  key: string
  /** `?crossApp=<target>` of the request, when the page named another app. */
  crossApp: string | null
  timeoutMs?: number
  /** Test seam: the host's imports file. Default: the real one. */
  loadImports?: () => Promise<ImportedMcpsConfig>
}

/** The deps of the call: the host's, with every way of naming a caller, a session or a human removed. */
function callDepsFor(call: OwnerCall, signal: AbortSignal, exposedToolsMode: AppToolCallDeps["exposedToolsMode"], pinnedRunner: "app" | "host"): AppToolCallDeps {
  const base: AppToolCallDeps = call.deps ?? {}
  const { caller: _c, approvals: _a, toolApprovalPolicy: _p, pageCall: _pc, toolLists: _t, exposedToolsMode: _m, unidentifiedCaller: _u, pinnedRunner: _r, ...rest } = base
  return { ...rest, signal, pinnedRunner, unidentifiedCaller: `owner-opening:${call.telegramUserId}`, ...(exposedToolsMode !== undefined ? { exposedToolsMode } : {}) }
}

/** A credential carried in a URL is never handed to the owner's page: the user-info part, and the usual secret query parameters. */
export function scrubOwnerResult<T>(result: T): T {
  const text = JSON.stringify(result)
  const cleaned = scrubUrlsIn(text)
  return cleaned === text ? result : (JSON.parse(cleaned) as T)
}

/** What a failed call tells the caller: a stable code, never the message (it can hold a host path, a driver's stderr or a stack). */
const FAILED_BODY = { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: "call_failed" }) }] }
const NEEDS_APPROVAL_BODY = { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: "approval_required" }) }] }
/** The `errorCode` of an error result (the body of `errorResult` is JSON in its one text block), or undefined. */
function errorCodeOf(result: unknown): string | undefined {
  const first = (result as { content?: Array<{ text?: unknown }> }).content?.[0]?.text
  try {
    const code = (JSON.parse(typeof first === "string" ? first : "") as { errorCode?: unknown }).errorCode
    return typeof code === "string" ? code : undefined
  } catch {
    return undefined
  }
}
function stableFailure(result: unknown): { kind: "failed"; body: unknown } | { kind: "changed" } | undefined {
  if ((result as { isError?: boolean } | undefined)?.isError !== true) return undefined
  const code = errorCodeOf(result)
  // Structured codes set where the refusal is made: the decided runner is no longer the one that could run the tool, or the authorization
  // (a rule, the call gate, an approval that was not given or could not be asked) stopped the call.
  if (code === "runner_changed") return { kind: "changed" }
  return { kind: "failed", body: code === "approval_required" ? NEEDS_APPROVAL_BODY : FAILED_BODY }
}

/** The audit word for an imported call that did not run or failed: a fixed word, never the server's text. */
function importedFailureReason(result: unknown): string {
  const text = String((result as { content?: Array<{ text?: unknown }> }).content?.[0]?.text ?? "")
  if (text.includes("nothing was sent") || text.includes("nothing was run")) return text.includes("cannot ask") ? "imported_guard_needs_approval" : "imported_guard_refused"
  return text.includes("x-client-resolve") ? "imported_client_resolve_refused" : "imported_call_failed"
}

async function decide(call: OwnerCall): Promise<{ decision: OwnerDecision; targetId: string } | { closed: string; access?: DoorAudit }> {
  const origin = call.appRegistry.getApp(call.appId)
  if (origin === undefined) return { closed: "app_unknown" }
  if (call.crossApp === null || call.crossApp === "") {
    const facts = await ownerAppFacts(origin)
    // The owner's agreement is read afresh at every call; the manifest takes no part in it. Without it the imports file is not even read.
    // It counts only for a key opened from the host's own button.
    const grant = call.fromButton ? await call.svc.importedOpenGrant(call.appId) : undefined
    let imported: OwnerAppFacts["imported"]
    if (grant !== undefined) {
      let aliasBoundTo: string | undefined
      try {
        aliasBoundTo = importAliasOwner(await (call.loadImports ?? loadImportedMcps)(), grant.alias)
      } catch {
        aliasBoundTo = undefined
      }
      imported = { alias: grant.alias, tools: grant.tools, aliasBoundTo }
    }
    return { decision: decideOwnerTool(imported === undefined ? facts : { ...facts, imported }, call.tool, call.args), targetId: call.appId }
  }
  // Another app, through `ui.crossApp` (rule 10): the target is judged on its own, by the same withdrawal checks as the key's app.
  const named = resolveInstalledAppId(call.appRegistry, call.crossApp) ?? call.crossApp
  if (isSameApp(named, call.appId)) return { closed: "cross_app_same_app" }
  const access = await call.svc.checkTargetApp(call.key, named)
  if (!access.ok) return { closed: "cross_app_target_refused", ...(access.access ? { access: access.access } : {}) }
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
  if ("closed" in decided) return { kind: "closed", reason: decided.closed, tool: call.tool, ...(decided.access ? { access: decided.access } : {}) }
  const { decision, targetId } = decided
  if (!decision.open) return { kind: "closed", reason: `closed_${decision.reason}`, tool: call.tool }
  const cross = targetId !== call.appId
  // A host tool is judged for this caller before it runs: deny rules and the action gate apply, and a call that would ask for a yes is refused.
  // An imported tool the owner agreed to is judged by the imported call guard (deny rules, hooks, `tools.modes`) for `owner-opening:<account>`: it is told who
  // calls (`ownerOpening` rides on the call) and refuses what would ask a human.
  if (decision.runner === "host") {
    // A read of one run or one session is open only when the host's own record ties it to the route's app.
    const notOwn = ownAppProblem(decision.tool, decision.args, call.appId)
    if (notOwn !== undefined) return { kind: "closed", reason: notOwn, tool: call.tool }
    const refusal = await ownerHostToolRefusal(decision.tool, decision.args, `owner-opening:${call.telegramUserId}`)
    if (refusal !== undefined) return { kind: "closed", reason: refusal, tool: call.tool }
  }
  // At most a few calls run at once per key; the slot comes back when the underlying work really ends, not when the answer is given.
  const release = call.svc.takeCallSlot(call.key)
  if (release === undefined) return { kind: "busy" }
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), call.timeoutMs ?? OWNER_CALL_TIMEOUT_MS)
  timer.unref?.()
  let started = false
  try {
    const mode = cross ? await resolveExposedToolsMode() : undefined
    const run = performAppToolCall(call.appRegistry, { appId: targetId, tool: decision.tool, args: decision.args }, callDepsFor(call, abort.signal, mode, decision.runner === "app" ? "app" : "host"))
    started = true
    void Promise.resolve(run).then(release, release)
    const timedOut = new Promise<"timeout">(resolve => abort.signal.addEventListener("abort", () => resolve("timeout"), { once: true }))
    const result = await Promise.race([run, timedOut])
    if (result === "timeout") {
      // The call is told to stop; whatever it answers later is dropped.
      run.catch(() => undefined)
      return { kind: "answer", status: 504, body: { ok: false, error: "call_timeout" } }
    }
    const failure = stableFailure(result)
    if (failure !== undefined && decision.runner === "imported") call.svc.audit({ ok: false, route: "call", appId: call.appId, telegramUserId: call.telegramUserId, tool: call.tool, reason: importedFailureReason(result) })
    if (cross) journalCrossAppCall({ originRouteApp: call.appId, targetApp: targetId, tool: decision.tool, result: failure !== undefined ? "error" : "ok" })
    if (failure?.kind === "changed") return { kind: "closed", reason: "runner_changed", tool: call.tool }
    if (failure !== undefined) return { kind: "answer", status: 200, body: failure.body }
    // An app's own answer, and the data plane of the app (run by the host, but the app's own data), are handed over as they are; any other host read is projected and scrubbed.
    const shown = decision.runner === "imported" ? scrubOwnerResult(result) : decision.runner === "host" && !OWNER_DATA_PLANE_TOOLS.includes(decision.tool) ? scrubOwnerResult(projectOwnerResult(decision.tool, result)) : result
    // Whatever ran: no link token and no button value leaves for the key (the other answers of this function are fixed words).
    const clean = redactOwnerResult(shown)
    if (Buffer.byteLength(JSON.stringify(clean), "utf8") > OWNER_CALL_MAX_RESULT_BYTES) return { kind: "answer", status: 502, body: { ok: false, error: "result_too_large" } }
    return { kind: "answer", status: 200, body: clean }
  } catch {
    // A throw from the tool, a driver or an import: the caller gets a code, the daemon's own logs keep the detail.
    return { kind: "answer", status: 200, body: FAILED_BODY }
  } finally {
    if (!started) release()
    clearTimeout(timer)
  }
}
