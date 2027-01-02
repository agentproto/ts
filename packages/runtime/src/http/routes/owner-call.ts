import { createHash } from "node:crypto"
/**
 * What happens to a tool call that carries an owner session key, once the key has been checked in full (AIP-53, owner opening, rules 7 to 11).
 *
 * Screen access uses the bounded owner-opening tool rules. A registry owner
 * uses the page dispatcher under the key, button and remote withdrawal checks.
 */

import { isSameApp, resolveInstalledAppId } from "@agentproto/apps"

import { decideCrossAppCall } from "../../apps/cross-app/decide.js"
import { CROSS_APP_APPROVAL_TIMED_OUT, holdCrossAppApproval } from "../../apps/cross-app/approval.js"
import { journalCrossAppCall } from "../../apps/cross-app/journal.js"
import { cardSaysRead, decideOwnerCrossAppTool, decideOwnerTool, type OwnerAppFacts, type OwnerDecision } from "../../apps/owner-opening/decide.js"
import { importAliasOwner, ownerAppFacts } from "../../apps/owner-opening/facts.js"
import { projectOwnerPageResult, projectOwnerResult, scrubUrlsIn } from "../../apps/owner-opening/project.js"
import { redactOwnerResult } from "../../apps/owner-opening/redact.js"
import { OWNER_DATA_PLANE_TOOLS, OWNER_PAGE_APP_ID_TOOLS, ownerPageClosedTool, type OwnerRefusalWhere } from "../../apps/owner-opening/closed-set.js"
import { installPlanSummary } from "../../apps/install/plan-tools.js"
import { ownAppProblem } from "../../apps/owner-opening/own-app.js"
import { AGENT_ONLY_RESTART_REFUSAL, runAgentSessionsOnly } from "../../lifecycle/agent-only-restart.js"
import { authorizeOwnerPageHostTool, ownerHostToolRefusal } from "../../apps/owner-opening/host-gate.js"
import { decideOwnerPageTool, ownerInnerName, type OwnerPageDecision } from "../../apps/owner-opening/page-decision.js"
import type { KeyCheck, OwnerOpening } from "../../apps/owner-opening/service.js"
import { buildCapabilities, type CapabilityList } from "../../apps/owner-opening/capabilities.js"
import type { AppRegistry } from "../../apps/registry.js"
import { appRunProblem, performAppToolCall, type AppToolCallDeps } from "../../apps/tools.js"
import type { DoorAudit } from "../../apps/owner-opening/access-door.js"
import { loadImportedMcps, type ImportedMcpsConfig } from "../../mcp/imports.js"
import { runWithLinkSender } from "../../messaging/turn-origin.js"
import { resolveExposedToolsMode } from "../../tools/exposed-tools-policy.js"
import { errorResult } from "../../apps/install/tool-result.js"
import { ownerCallMessage } from "../../apps/owner-opening/bridge-script.js"
import { ownerFailureReason, refusalWhere, type OwnerRefusalSurface } from "../../apps/owner-opening/failure-reason.js"

/** The longest a call made with a key may run, and the largest answer it may return. */
export const OWNER_CALL_TIMEOUT_MS = 60_000
export const OWNER_CALL_MAX_RESULT_BYTES = 2 * 1024 * 1024

export type OwnerCallOutcome =
  | { kind: "answer"; status: number; body: unknown }
  | { kind: "busy" }
  | { kind: "closed"; reason: string; tool: string; access?: DoorAudit; where?: OwnerRefusalWhere }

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
  toolAccess?: "owner" | "screen"
  namesSession?: boolean
  french?: boolean
  /** The session key of the request: the key of the slots of calls running at once. */
  key: string
  /** `?crossApp=<target>` of the request, when the page named another app. */
  crossApp: string | null
  timeoutMs?: number
  /** Test seam: the host's imports file. Default: the real one. */
  loadImports?: () => Promise<ImportedMcpsConfig>
  /** How the app's facts are read. The capability list, which judges many calls at once, reads each app once. */
  facts?: typeof ownerAppFacts
}

type PageDecision = Extract<OwnerPageDecision, { open: true }>
type PageRun = { targetId: string; decision: PageDecision; plan?: ReturnType<typeof installPlanSummary> }

/** Refusals named `cross_app_*` that do not come from the shared cross-app decision. */
const NOT_SHARED_DECISION: ReadonlySet<string> = new Set(["cross_app_runner", "cross_app_same_app", "cross_app_target_refused"])

async function decidePage(call: OwnerCall): Promise<PageRun | Extract<OwnerCallOutcome, { kind: "closed" }> | undefined> {
  if (call.toolAccess !== "owner") return undefined
  const tool = ownerInnerName(call.tool, call.args)
  const refuse = (reason: string): Extract<OwnerCallOutcome, { kind: "closed" }> => ({ kind: "closed", reason, tool, where: "paired-browser" })
  if (call.namesSession) return refuse("session_named")
  const cross = Boolean(call.crossApp)
  let targetId = call.appId
  if (call.crossApp) {
    const named = resolveInstalledAppId(call.appRegistry, call.crossApp) ?? call.crossApp
    if (isSameApp(named, call.appId)) return refuse("cross_app_same_app")
    const target = await call.svc.checkTargetApp(call.key, named, true)
    if (!target.ok) return { ...refuse("cross_app_target_refused"), ...(target.access ? { access: target.access } : {}) }
    if (target.toolAccess !== "owner") return undefined
    targetId = target.appId
  }
  const app = call.appRegistry.getApp(targetId)
  if (app === undefined) return refuse("app_unknown")
  const decision = decideOwnerPageTool({
    registry: call.appRegistry, originId: call.appId, facts: await (call.facts ?? ownerAppFacts)(app), cross, tool: call.tool, args: call.args,
    fromButton: call.fromButton, canKeepApproval: call.deps?.approvals !== undefined,
  })
  if (!decision.open) {
    // The shared decision's refusal is recorded as the other cross-app routes record it; the owner's own refusals are not part of it.
    if (cross && decision.reason.startsWith("cross_app_") && !NOT_SHARED_DECISION.has(decision.reason)) {
      journalCrossAppCall({ originRouteApp: call.appId, targetApp: targetId, tool: decision.tool, result: `refused:${decision.reason.slice("cross_app_".length)}` })
    }
    return { kind: "closed", reason: decision.reason, tool: decision.tool, where: decision.where ?? "paired-browser" }
  }
  // A host tool that names another installed app is judged for that app too, as a cross-app call is. The app's own closed list, `access.remote` and isolation
  // say what is opened to a messaging client, not what the App Store page manages, so only the records are asked.
  if (decision.runner === "host" && OWNER_PAGE_APP_ID_TOOLS.has(decision.tool)) {
    const named = decision.args.appId
    // An app that is not installed yet is judged by its id as the records name it: an explicit deny reaches it.
    const resolved = typeof named === "string" && named !== "" ? resolveInstalledAppId(call.appRegistry, named) ?? named : undefined
    if (resolved !== undefined && !isSameApp(resolved, call.appId)) {
      const managed = await call.svc.checkTargetApp(call.key, resolved, "manage")
      if (!managed.ok || managed.toolAccess !== "owner") return { ...refuse("app_target_refused"), ...(managed.ok ? {} : managed.access ? { access: managed.access } : {}) }
    }
  }
  // A plan is applied from its token: the registry is asked about the apps the plan will really install, and the card names them and their sources.
  let plan: PageRun["plan"]
  if (decision.runner === "host" && decision.tool === "app_install_plan_apply") {
    plan = installPlanSummary(call.appRegistry, decision.args.planToken)
    if (plan !== undefined) {
      for (const id of new Set([plan!.root, ...plan!.steps.map(step => step.appId)])) {
        const resolved = resolveInstalledAppId(call.appRegistry, id) ?? id
        if (isSameApp(resolved, call.appId)) continue
        const managed = await call.svc.checkTargetApp(call.key, resolved, "manage")
        if (!managed.ok || managed.toolAccess !== "owner") return { ...refuse("app_target_refused"), ...(managed.ok ? {} : managed.access ? { access: managed.access } : {}) }
      }
    }
  }
  return { targetId, decision, ...(plan === undefined ? {} : { plan }) }
}

async function performOwnerPageCall(call: OwnerCall, { targetId, decision, plan }: PageRun, signal: AbortSignal, waitUntil: number): Promise<unknown> {
  const { caller: _c, pageCall: _p, exposedToolsMode: _m, toolLists: _t, unidentifiedCaller: _u, pinnedRunner: _r, ...base } = call.deps ?? {}
  const cross = targetId !== call.appId
  const input = { appId: targetId, tool: decision.tool, args: decision.args }
  // One line per cross-app call, as the other routes write it: never any argument.
  const journal = (result: string): void => { if (cross) journalCrossAppCall({ originRouteApp: call.appId, targetApp: targetId, tool: decision.tool, result }) }
  const recheckBeforeRun = async (): Promise<string | undefined> => {
    const key = await call.svc.checkKey(call.key, call.appId, true)
    if (!key.ok || key.appId !== call.appId || key.telegramUserId !== call.telegramUserId || key.toolAccess !== "owner") return "owner_access_withdrawn"
    const checked = await decidePage({ ...call, fromButton: key.fromButton === true, toolAccess: key.toolAccess })
    if (!checked || "kind" in checked || checked.targetId !== targetId || checked.decision.runner !== decision.runner || checked.decision.read !== decision.read ||
        checked.decision.approveCrossApp !== decision.approveCrossApp) return "owner_access_withdrawn"
    return base.recheckBeforeRun?.()
  }
  const scope = createHash("sha256").update(call.key).digest("hex")
  const dispatch = base.dispatchTool
  const deps: AppToolCallDeps = {
    ...base, signal, recheckBeforeRun, recheckEveryRun: true,
    ...(decision.runner === "app" && !decision.approveCrossApp
      ? { ownerApproval: { requester: `owner-opening:${scope}`, waitUntil, recheck: recheckBeforeRun } } : {}),
    importedCallSubject: `owner-opening:${call.telegramUserId}`,
    ...(decision.runner === "imported" ? { ownerPageImport: true } : { pinnedRunner: decision.runner }),
    ...(cross ? { exposedToolsMode: await resolveExposedToolsMode() } : { pageCall: true }),
    ...(dispatch === undefined ? {} : { dispatchTool: async (tool, args) => {
      try {
        await authorizeOwnerPageHostTool({ tool, args, readOnly: decision.read, signal, recheck: recheckBeforeRun, waitUntil, scope, ...(plan === undefined ? {} : { plan }) })
      } catch (error) {
        return errorResult("The call was refused.", (error as { errorCode?: string }).errorCode ?? "call_failed")
      }
      signal.throwIfAborted()
      // The tool itself, once the key, the grant and any card have been checked, runs as the owner's call from Telegram. The mark is built here from the
      // verified account only (never from an argument, a header or the page) and ends with this call.
      const run = () => runWithLinkSender({ telegramUserId: call.telegramUserId }, () => dispatch(tool, args), { owner: true })
      return tool === "session_restart" ? runAgentSessionsOnly(run) : run()
    } }),
  }
  if (decision.approveCrossApp) {
    const app = call.appRegistry.getApp(targetId)
    const entry = app?.exposes?.tools?.find(item => item.id === decision.tool && item.access === "approve")
    if (!app || !entry || !deps.approvals) return errorResult("Approval is unavailable.", "approval_required")
    const problem = await appRunProblem(call.appRegistry, app)
    if (problem) {
      journal("refused:approval")
      return errorResult("This app is unavailable.", "call_failed")
    }
    const refusal = await holdCrossAppApproval(deps.approvals, { originApp: call.appId, targetApp: targetId, entry, args: decision.args, signal, ...(deps.approvalTimeoutMs === undefined ? {} : { timeoutMs: deps.approvalTimeoutMs }) })
    journal(refusal === undefined ? "approved" : "refused:approval")
    // A card was opened and nobody answered in time: the request has ended, a later yes cannot run this call, a new try opens a new card.
    if (refusal === CROSS_APP_APPROVAL_TIMED_OUT) return errorResult("The approval timed out.", "approval_timed_out")
    if (refusal !== undefined) return errorResult("The call needs approval.", "approval_required")
    deps.crossAppApproved = true
  }
  const result = await performAppToolCall(call.appRegistry, input, deps)
  journal((result as { isError?: boolean } | undefined)?.isError === true ? "error" : "ok")
  return result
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

/** Host and imported results can themselves be inside the page dispatcher's text envelope. */
function pageFailure(result: unknown): { result: unknown; code: string } | undefined {
  for (let depth = 0; depth < 3; depth++) {
    if (result === null || typeof result !== "object") return undefined
    const message = result as { isError?: boolean; content?: Array<{ text?: unknown }> }
    if (message.isError === true && Array.isArray(message.content)) return { result, code: errorCodeOf(result) ?? "call_failed" }
    const first = message.content?.[0]?.text
    if (typeof first !== "string") return undefined
    try { result = JSON.parse(first) as unknown } catch { return undefined }
  }
  return undefined
}

function pageError(call: OwnerCall, code: string, where?: OwnerRefusalWhere, timedOut = false, action?: OwnerRefusalSurface): unknown {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: code, message: ownerCallMessage(timedOut ? "approval_timed_out" : code, where, call.french, action), ...(where ? { where } : {}), ...(timedOut ? { timedOut: true } : {}), ...(action ? { action } : {}) }) }] }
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
    const facts = await (call.facts ?? ownerAppFacts)(origin)
    // The owner's agreement is read afresh at every call; the manifest takes no part in it. Without it the imports file is not even read.
    // It counts only for a key opened from the host's own button.
    const grant = call.fromButton && call.toolAccess !== "screen" ? await call.svc.importedOpenGrant(call.appId) : undefined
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
    const decision = decideOwnerTool(imported === undefined ? facts : { ...facts, imported }, call.tool, call.args)
    if (call.toolAccess === "screen" && decision.open && decision.runner === "app") {
      const card = facts.cards.get(decision.tool)
      const access = facts.exposes.get(decision.tool)
      if (!card || !cardSaysRead(card) || (access !== undefined && access !== "read")) return { closed: "screen_read_only" }
    }
    return { decision, targetId: call.appId }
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

type Closed = Extract<OwnerCallOutcome, { kind: "closed" }>
type Admitted = { kind: "open"; page: PageRun | undefined; decision: Extract<OwnerDecision | OwnerPageDecision, { open: true }>; targetId: string; tool: string }

/**
 * Whether the owner's door lets this call through, and who runs it. Runs nothing. Every call made with a key is judged here, and so is every
 * entry of the capability list (`ownerKeyCapabilities`): the list cannot say something the door does not.
 * The host's own rules (action gate, approval rules) and approval cards come after, when the call runs.
 */
export async function decideOwnerDoor(call: OwnerCall): Promise<Admitted | Closed> {
  const page = await decidePage(call)
  if (page && "kind" in page) return page
  const decided = page ?? await decide(call)
  const tool = call.toolAccess === undefined ? call.tool : ownerInnerName(call.tool, call.args)
  if ("closed" in decided) return { kind: "closed", reason: decided.closed, tool, ...(decided.access ? { access: decided.access } : {}) }
  const { decision, targetId } = decided
  if (!decision.open) return { kind: "closed", reason: `closed_${decision.reason}`, tool }
  // A read of one run or one session is open only when the host's own record ties it to the route's app.
  if (!page && decision.runner === "host") {
    const notOwn = ownAppProblem(decision.tool, decision.args, call.appId)
    if (notOwn !== undefined) return { kind: "closed", reason: notOwn, tool }
  }
  return { kind: "open", page, decision, targetId, tool }
}

/** What a refusal of the door tells the page: the stable code, and for a registry owner the place where the gesture is done. */
export function ownerRefusalFields(closed: Closed, toolAccess: OwnerCall["toolAccess"]): { error: string; where?: OwnerRefusalWhere } {
  const error = closed.reason === "button_required" ? "owner_button_required" : "host_only"
  const where = toolAccess !== "owner" ? undefined : closed.where ?? ownerPageClosedTool(closed.tool)?.where ?? "paired-browser"
  return { error, ...(where ? { where } : {}) }
}

/**
 * What this key may do, for the page to display. Each entry is the answer of `decideOwnerDoor` to the witness call of that name, with the key's
 * access re-read now. A refused key gives the key check's own refusal, never a list.
 */
export async function ownerKeyCapabilities(input: {
  appRegistry: AppRegistry
  deps: AppToolCallDeps | undefined
  svc: OwnerOpening
  appId: string
  key: string
  channel: string
  loadImports?: () => Promise<ImportedMcpsConfig>
}): Promise<{ ok: true; capabilities: CapabilityList } | Extract<KeyCheck, { ok: false }>> {
  const { svc, key } = input
  const checked = await svc.checkKey(key, input.appId, true)
  if (!checked.ok) return checked
  const facts = new Map<string, ReturnType<typeof ownerAppFacts>>()
  const grants = new Map<string, ReturnType<OwnerOpening["importedOpenGrant"]>>()
  const once = <T>(cache: Map<string, T>, id: string, read: () => T): T => cache.get(id) ?? cache.set(id, read()).get(id)!
  const fromButton = checked.fromButton === true
  const base: Omit<OwnerCall, "tool" | "args"> = {
    appRegistry: input.appRegistry,
    deps: input.deps,
    svc: { ...svc, importedOpenGrant: id => once(grants, id, () => svc.importedOpenGrant(id)) },
    appId: checked.appId,
    telegramUserId: checked.telegramUserId,
    fromButton,
    toolAccess: checked.toolAccess,
    key,
    crossApp: null,
    facts: app => once(facts, app.appId, () => ownerAppFacts(app)),
    ...(input.loadImports ? { loadImports: input.loadImports } : {}),
  }
  const list = await buildCapabilities(
    { access: checked.toolAccess === "screen" ? "guest" : "owner", channel: input.channel, fromButton, appId: checked.appId },
    undefined,
    async (tool, args) => {
      const judged = await decideOwnerDoor({ ...base, tool, args })
      if (judged.kind === "open") return { can: true }
      return { can: false, where: ownerRefusalFields(judged, checked.toolAccess).where }
    },
  )
  return { ok: true, capabilities: list }
}

/** Decides and, when the call is open, runs it. */
export async function runOwnerCall(call: OwnerCall): Promise<OwnerCallOutcome> {
  const judged = await decideOwnerDoor(call)
  if (judged.kind === "closed") return judged
  const { page, decision, targetId, tool: toolForAudit } = judged
  const cross = targetId !== call.appId
  // A host tool is judged for this caller before it runs: deny rules and the action gate apply, and a call that would ask for a yes is refused.
  // An imported tool the owner agreed to is judged by the imported call guard (deny rules, hooks, `tools.modes`) for `owner-opening:<account>`: it is told who
  // calls (`ownerOpening` rides on the call) and refuses what would ask a human.
  if (!page && decision.runner === "host") {
    const refusal = await ownerHostToolRefusal(decision.tool, decision.args, `owner-opening:${call.telegramUserId}`)
    if (refusal !== undefined) return { kind: "closed", reason: refusal, tool: toolForAudit }
  }
  const audit = (reason: string): void => {
    if (!page || page.decision.read) return
    call.svc.audit({ ok: reason === "ok", route: "call", appId: targetId, telegramUserId: call.telegramUserId, tool: toolForAudit, reason })
  }
  // At most a few calls run at once per key; the slot comes back when the underlying work really ends, not when the answer is given.
  const release = call.svc.takeCallSlot(call.key)
  if (release === undefined) {
    audit("too_many_calls")
    return { kind: "busy" }
  }
  const abort = new AbortController()
  const timeoutMs = call.timeoutMs ?? OWNER_CALL_TIMEOUT_MS
  const waitUntil = Date.now() + Math.max(0, timeoutMs - Math.min(1_000, timeoutMs / 2))
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  timer.unref?.()
  let started = false
  try {
    const run = page
      ? performOwnerPageCall(call, page, abort.signal, waitUntil)
      : performAppToolCall(call.appRegistry, { appId: targetId, tool: decision.tool, args: decision.args }, callDepsFor(call, abort.signal, cross ? await resolveExposedToolsMode() : undefined, decision.runner === "app" ? "app" : "host"))
    started = true
    void Promise.resolve(run).then(release, release)
    const timedOut = new Promise<"timeout">(resolve => {
      if (abort.signal.aborted) resolve("timeout")
      else abort.signal.addEventListener("abort", () => resolve("timeout"), { once: true })
    })
    const result = await Promise.race([run, timedOut])
    if (result === "timeout") {
      // The call is told to stop; whatever it answers later is dropped.
      run.catch(() => undefined)
      audit("call_timeout")
      return { kind: "answer", status: 504, body: { ok: false, error: "call_timeout", ...(page ? { message: ownerCallMessage("call_timeout", undefined, call.french) } : {}) } }
    }
    if (page) {
      const failure = pageFailure(result)
      if (failure) {
        const pending = decision.runner !== "imported" && failure.code === "approval_pending"
        const importReason = decision.runner === "imported" ? importedFailureReason(failure.result) : undefined
        const timedOut = failure.code === "approval_timed_out"
        // A compaction or a parked question that its session reserves to the operator keeps its own sentence, not the generic one.
        const reserved = /reserves compaction to the operator|requires the operator's agreement to compact/.test(JSON.stringify(failure.result))
        const terminal = JSON.stringify(failure.result).includes(AGENT_ONLY_RESTART_REFUSAL)
        const code = terminal ? "terminal_restart" : reserved ? "compaction_reserved" : pending || timedOut || importReason === "imported_guard_needs_approval" ? "approval_required" : failure.code === "access_withdrawn" || failure.code === "approval_required" ? failure.code : "call_failed"
        // A failure that reaches the page keeps the SHAPE of what the tool said — a code it gave, or a `<tool>: no <thing>` form whose words may be
        // printed — never the text itself (it can name a host path, a driver's stderr or a stack). The journal gets the shape whole; the page gets
        // the surface it can act on (`action`), so it can say what to do without reading any tool text.
        const shape = code === "call_failed" ? ownerFailureReason(failure.result) ?? "tool_error" : undefined
        audit(importReason ?? (timedOut ? "approval_timed_out" : shape === undefined ? code : `call_failed:${shape}`))
        return { kind: "answer", status: 200, body: pageError(call, code, code === "approval_required" ? (pending || timedOut ? "approval-card" : "paired-browser") : code === "access_withdrawn" ? "reopen" : undefined, timedOut, refusalWhere(shape)) }
      }
    } else {
      const failure = stableFailure(result)
      if (failure !== undefined && decision.runner === "imported") call.svc.audit({ ok: false, route: "call", appId: call.appId, telegramUserId: call.telegramUserId, tool: call.tool, reason: importedFailureReason(result) })
      if (cross) journalCrossAppCall({ originRouteApp: call.appId, targetApp: targetId, tool: decision.tool, result: failure !== undefined ? "error" : "ok" })
      if (failure?.kind === "changed") return { kind: "closed", reason: "runner_changed", tool: call.tool }
      if (failure !== undefined) return { kind: "answer", status: 200, body: failure.body }
    }
    // An app's own answer, and the data plane of the app (run by the host, but the app's own data), are handed over as they are; any other host read is projected and scrubbed.
    const shown = page ? scrubOwnerResult(projectOwnerPageResult(result, decision.tool))
      : decision.runner === "imported" ? scrubOwnerResult(result)
      : decision.runner === "host" && !OWNER_DATA_PLANE_TOOLS.includes(decision.tool) ? scrubOwnerResult(projectOwnerResult(decision.tool, result)) : result
    // Whatever ran: no link token and no button value leaves for the key (the other answers of this function are fixed words).
    const clean = redactOwnerResult(shown)
    if (Buffer.byteLength(JSON.stringify(clean), "utf8") > OWNER_CALL_MAX_RESULT_BYTES) {
      audit("result_too_large")
      return { kind: "answer", status: 502, body: { ok: false, error: "result_too_large", ...(page ? { message: ownerCallMessage("result_too_large", undefined, call.french) } : {}) } }
    }
    audit("ok")
    return { kind: "answer", status: 200, body: clean }
  } catch {
    // A throw from the tool, a driver or an import: the caller gets a code, the daemon's own logs keep the detail.
    audit("call_failed")
    return { kind: "answer", status: 200, body: page ? pageError(call, "call_failed") : FAILED_BODY }
  } finally {
    if (!started) release()
    clearTimeout(timer)
  }
}
