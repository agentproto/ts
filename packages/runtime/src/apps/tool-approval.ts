/**
 * Approval gate for an app-bundled tool.
 *
 * A `policy:<name>` tool consults the supplied approval policy; a caller that
 * passes none still refuses the call (fail closed). The daemon supplies
 * `defaultToolApprovalPolicy` at every approval site: it answers `approve`,
 * so a `policy:<name>` tool that nothing pins asks for a human approval and
 * never runs without one (before the default was supplied, the same call was
 * refused outright). A `tools.modes` pin on the tool, its action or the
 * policy itself overrides the policy's answer.
 */
import { recheckBeforeRunning, type RecheckBeforeRun } from "./call-seams.js"
import type { ToolHandle } from "@agentproto/tool"
import { currentRunLaunchers } from "../orchestration/run-launchers-context.js"
import { toolDenyRefusal } from "../tools/tool-deny-gate.js"
import { grantsOfCaller, type InheritedNow } from "../tools/inherit-deny.js"
import type { Grant } from "@agentproto/policy"
import { grantsJudgedFor, launchersNow } from "../sessions/launcher-grants.js"
import { reachableNames } from "./reachable-names.js"
import type { ApprovalOrigin, ApprovalRequester, ApprovalStatus } from "../approvals/types.js"
import { DEFAULT_CARD_TTL_MS } from "../approvals/call-gate/hold.js"
import { requestHumanApproval, type HumanApprovalRequest } from "../approvals/human-approval.js"
import { principalOfOrigin } from "../approvals/origin.js"
import { installedActionGate, type ActionGate } from "../permissions/action-gate.js"
import { payloadSha256 } from "../approvals/canonical.js"
import { appTarget } from "../permissions/target-id.js"
import { maskedPreview } from "../approvals/masked-preview.js"
import { recordingGate } from "../approvals/app-calls/launch.js"
import { declaresApprovalInput, holdGranted, type GrantedLink } from "../approvals/app-calls/granted.js"
import { CallGateRefusal, factsOf, installedCallGate, intakeOf, logPass, type CallGate, type GateCall } from "../approvals/call-gate/index.js"
import type { DeclaredDefault } from "../approvals/rules/types.js"
import { appToolModeTarget, authorizeToolMode, declaredToolAction, toolModeForApprovalClass, type ToolExecutionMode, type ToolModeResolver } from "../tool-mode/index.js"

/** The error `authorizeAppTool` throws when it stops a call: a rule, the call gate, a missing or refused yes, a timeout, a stop. Callers read the class, never the text. */
export class ApprovalRefusal extends Error {
  constructor(message: string, readonly pending = false, readonly timedOut = false) {
    super(message)
    this.name = "ApprovalRefusal"
  }
}

export type ToolPolicyDecision = "allow" | "deny" | "approve"
export type ToolApprovalPolicy = (policy: string, tool: ToolHandle, args: Record<string, unknown>, appId: string) => Promise<ToolPolicyDecision> | ToolPolicyDecision

/**
 * The daemon's default policy: it ships no policy engine yet, so every
 * `policy:<name>` reference answers `approve` — the call routes through the
 * approval engine, where a human decides. A `tools.modes` line on the tool,
 * its action or the policy itself (`policy:<name>` target) overrides this
 * answer: `approve` asks through the approval engine anyway, `bypass` runs
 * without a verdict (an explicit deny verdict from the action gate still
 * applies), `auto` runs without a prompt.
 */
export const defaultToolApprovalPolicy: ToolApprovalPolicy = () => "approve"
type GateRecord = { id: string; status: ApprovalStatus }
export interface AppToolApprovals {
  request(input: HumanApprovalRequest & { appId: string }, requester: ApprovalRequester): GateRecord
  wait(id: string, timeoutMs: number): Promise<GateRecord | undefined>
  consume(id: string, requester: ApprovalRequester, payload: unknown): unknown
  /** Optional: hold an approval the app already obtained for the call that names it (one card under `ask`). */
  reserveGranted?: GrantedLink["reserveGranted"]
  releaseReserved?: GrantedLink["releaseReserved"]
}


/**
 * Register the action a bundled tool declares (its TOOL.md metadata) in the
 * action gate's registry, so the call is classified and a user setting can
 * target the action id. The effect class comes from the tool's own `mutates`:
 * a tool that lists none has none. Idempotent; a no-op without an installed gate.
 */
export function declareAppToolActions(appId: string, tools: readonly ToolHandle[]): void {
  const gate = installedActionGate()
  if (!gate) return
  for (const tool of tools) {
    const action = declaredToolAction(tool.metadata)
    if (action === undefined) continue
    gate.registry.declare({
      tool: appToolModeTarget(appId, tool.id),
      action,
      effect: tool.mutates.length > 0 ? "effect" : "none",
    })
  }
}

/** The default a tool declares, as the rules read it. */
function declaredDefaultOf(approval: string): DeclaredDefault {
  return approval === "auto" || approval === "on-mutate" || approval.startsWith("policy:") ? (approval as DeclaredDefault) : "always"
}

export interface OwnerAppApproval {
  requester: string
  waitUntil: number
  recheck: RecheckBeforeRun
}

type AuthorizeOptions = { ownerApproval?: OwnerAppApproval; approvals?: AppToolApprovals; policy?: ToolApprovalPolicy; callerSessionId?: string; origin?: ApprovalOrigin; signal?: AbortSignal; timeoutMs?: number; onApproved?: (id: string, exception?: true) => void; onGateCall?: (call: GateCall) => void; linkSession?: string; onHeld?: (id: string) => void; /** A person's yes is used for this call, new or already held. Unlike `onApproved`, every launcher's judgement keeps it. */ onYes?: () => void; actionGate?: ActionGate; mode?: ToolModeResolver; log?: (line: string) => void; callGate?: CallGate; reachable?: readonly string[]; unidentified?: string; callerDenyGrants?: readonly Grant[]; callerInherited?: InheritedNow }

/**
 * Never execute without the declared policy and a human decision when required.
 *
 * Called from a step of a workflow run with no caller of its own, the call is judged for the sessions behind the run: their
 * explicit refusals first (all of them), then once for each session still there and once for the sessions that are gone
 * (an unidentified caller). The judging itself (`judgeAppTool`) never fans out, so a call with no caller cannot loop.
 */
export async function authorizeAppTool(tool: ToolHandle, appId: string, args: Record<string, unknown>, opts: AuthorizeOptions): Promise<void> {
  const launchers = opts.callerSessionId === undefined && opts.origin === undefined ? currentRunLaunchers() : undefined
  if (launchers === undefined || launchers.length === 0) return judgeAppTool(tool, appId, args, opts)
  if (opts.signal?.aborted) throw new ApprovalRefusal("approval cancelled; tool was not executed")
  // The names an explicit refusal may use: the tool's real exposed name when the caller knows the installed app (then only it counts).
  const names = opts.reachable ?? reachableNames(undefined, tool.id, appId)
  const now = await launchersNow(launchers)
  for (const l of now.launchers) {
    const refusal = names.map(n => toolDenyRefusal(grantsJudgedFor(l, n, now.mode), n, l.sessionId)).find(r => r !== undefined)
    if (refusal) throw new ApprovalRefusal(`${refusal.reason}; tool was not executed`)
  }
  const units: Array<string | undefined> = launchers.filter(l => l.gone !== true).map(l => l.sessionId)
  const goneId = launchers.find(l => l.gone === true)?.sessionId
  if (goneId !== undefined) units.push(undefined)
  // The last judgement is the call itself and keeps the callbacks it was given; the others are asked the same questions.
  for (const [i, unit] of units.entries()) {
    const last = i === units.length - 1
    const base = last ? opts : { ...opts, onApproved: undefined, onGateCall: undefined, linkSession: undefined, onHeld: undefined }
    await judgeAppTool(tool, appId, args, unit === undefined ? { ...base, ...(goneId !== undefined ? { unidentified: goneId } : {}) } : { ...base, callerSessionId: unit })
  }
}

async function judgeAppTool(
  tool: ToolHandle,
  appId: string,
  args: Record<string, unknown>,
  opts: AuthorizeOptions,
): Promise<void> {
  if (opts.signal?.aborted) throw new ApprovalRefusal("approval cancelled; tool was not executed")
  // A tool the session is refused by any name it answers to is refused here, through every door, before any rule is read or any question asked.
  if (opts.callerSessionId !== undefined && ((opts.callerDenyGrants?.length ?? 0) > 0 || opts.callerInherited !== undefined)) {
    const caller = { denyGrants: opts.callerDenyGrants, inherited: opts.callerInherited }
    const refusal = (opts.reachable ?? reachableNames(undefined, tool.id, appId)).map(n => toolDenyRefusal(grantsOfCaller(caller, n, opts.callerSessionId), n, opts.callerSessionId)).find(r => r !== undefined)
    if (refusal) throw new ApprovalRefusal(`${refusal.reason}; tool was not executed`)
  }
  // A TOOL.md may declare the action it performs; register it (idempotent) so
  // the action gate classifies the call and a user setting can target the id.
  declareAppToolActions(appId, [tool])
  let decision: ToolPolicyDecision
  const gate = opts.actionGate ?? installedActionGate()
  const action = gate?.decide({
    site: "app",
    tool: appToolModeTarget(appId, tool.id),
    callerSessionId: opts.callerSessionId,
    mutates: tool.mutates,
  })
  // The content a request about this call pins; the same one the request below carries.
  const payload = { appId, toolId: tool.id, version: tool.version ?? null, approval: tool.approval, inputHash: payloadSha256(args) }
  const target = appToolModeTarget(appId, tool.id)
  const agentSession = opts.callerSessionId ?? opts.origin?.rootSessionId
  // An explicit deny verdict from the action gate is final, in every mode: it answers before any rule is read, and no rule or exception lifts it.
  if (action?.verdict === "deny") throw new ApprovalRefusal(`${action.reason}; tool was not executed`)
  // One resolution for every site. No `approvals.rules` block: it says `path` and nothing below changes.
  const gated = await recordingGate(opts.callGate ?? installedCallGate(), opts.onGateCall)?.check({
    site: "app", target, payload,
    // Whoever the call runs for: the session that made it, else the root of the lineage that started it. Nobody: an unknown agent.
    ...(agentSession !== undefined ? { sessionId: agentSession } : opts.ownerApproval ? { unidentified: opts.ownerApproval.requester } : opts.unidentified !== undefined ? { unidentified: opts.unidentified } : {}),
    declaredDefault: declaredDefaultOf(tool.approval),
    shown: args,
    mutates: tool.mutates.length > 0,
    ...(declaredToolAction(tool.metadata) !== undefined ? { action: declaredToolAction(tool.metadata)! } : {}),
    ...(tool.approval.startsWith("policy:") && opts.policy
      ? { policyVerdict: async (ref: string) => { const d = await opts.policy!(ref, tool, args, appId); return d === "allow" ? "allow" as const : d === "approve" ? "ask" as const : "deny" as const } }
      : {}),
  })
  if (gated?.kind === "refuse") throw new CallGateRefusal(gated.refusal)
  // Whoever the gate looked for the approval under is who asks and who consumes: the session of the call, else the root of its lineage.
  const requester: ApprovalRequester = gated !== undefined && gated.kind !== "path" && agentSession !== undefined
    ? { sessionId: agentSession }
    // A call made for an owner's page is asked, held and consumed under that owner's requester in every branch (a rule, the tool's own class or an ask
    // verdict alike), never as the operator; a session that is gone is asked for in its own name too.
    : opts.ownerApproval ? { sessionId: opts.ownerApproval.requester }
    : opts.callerSessionId ? { sessionId: opts.callerSessionId } : opts.unidentified !== undefined ? { sessionId: opts.unidentified } : { operator: true }
  if (gated?.kind === "approved") {
    // An approval the agent already holds for this very call (a voluntary request, an exception): used once.
    if (!opts.approvals) throw new ApprovalRefusal("approval engine is not available; tool was not executed")
    if (opts.ownerApproval) await recheckBeforeRunning(opts.ownerApproval.recheck, opts.signal)
    opts.approvals.consume(gated.id, requester, payload)
    opts.onApproved?.(gated.id, gated.exception)
    opts.onYes?.()
    return
  }
  // The action gate's ask verdict forces a human decision in every mode but bypass, the tool's own default included.
  const ask = action?.verdict === "ask"
  if (gated?.kind === "pass") {
    logPass(opts.log, target, gated)
    if (!ask) return
  }
  let resolved: Awaited<ReturnType<typeof authorizeToolMode>>
  let userMode: ToolExecutionMode | undefined
  if (gated?.kind === "ask" || gated?.kind === "pass") {
    // A rule answered (and `tools.modes` is part of the rules): the older path is not consulted.
    resolved = undefined
  } else {
    resolved = await authorizeToolMode(opts, {
      appId,
      toolId: tool.id,
      action: declaredToolAction(tool.metadata),
      // A `policy:<name>` tool resolves a pin on the policy's own target
      // (`policy:<name>`) too, after the tool and action pins.
      ...(tool.approval.startsWith("policy:") ? { policy: tool.approval.slice("policy:".length) } : {}),
      // The owner's bypass applies to the owner only: a session caller names
      // itself, an in-process caller is the owner. A harness, workflow or cron
      // call resolves to the root of its lineage, so a deep step can never
      // receive a bypass its lineage does not have.
      // A session that is gone is neither the owner nor a session of its own: no line written for the owner applies to it.
      principal: principalOfOrigin(opts.origin, opts.callerSessionId ?? (opts.unidentified !== undefined ? "unidentified" : "owner")),
      appDefault:
        tool.approval === "on-mutate"
          ? tool.mutates.length === 0 ? "auto" : "approve"
          : toolModeForApprovalClass(tool.approval),
    })
    if (resolved?.mode === "bypass") {
      // No verdict consulted, no prompt: the journal line is the audit trail.
      gate?.bypassed?.({ site: "app", tool: appToolModeTarget(appId, tool.id), callerSessionId: opts.callerSessionId })
      return
    }
  }
  userMode = resolved?.source === "app-default" ? undefined : resolved?.mode
  if (gated?.kind !== "ask") {
    if (userMode === "auto" && !ask) return
    if (userMode === undefined && !ask && gated?.kind !== "pass") {
      // No user setting: the tool's own declared class, unchanged.
      if (tool.approval === "auto") return
      if (tool.approval === "on-mutate" && tool.mutates.length === 0) return
      if (tool.approval.startsWith("policy:")) {
        if (!opts.policy) throw new ApprovalRefusal(`approval policy '${tool.approval}' is not configured; tool was not executed`)
        decision = await opts.policy(tool.approval.slice(7), tool, args, appId)
        if (opts.signal?.aborted) throw new ApprovalRefusal("approval cancelled; tool was not executed")
        if (decision === "allow") return
        if (decision !== "approve") throw new ApprovalRefusal(`approval policy '${tool.approval}' refused the call; tool was not executed`)
      }
    }
  }
  if (!opts.approvals) throw new ApprovalRefusal("approval engine is not available; tool was not executed")
  if (gated?.kind === "ask" && opts.linkSession !== undefined && declaresApprovalInput(tool)) {
    // The app already holds a yes for this tool and the call names it: hold it for this call, no second card.
    const held = holdGranted(opts.approvals, { named: args.approvalId, appId, target, sessionId: opts.linkSession, today: { policyRuleIds: gated.open.intake.policyRuleIds, responders: gated.open.facts.responders } })
    if (held !== undefined) {
      opts.onYes?.()
      return void opts.onHeld?.(held)
    }
  }
  // Only a digest of the input is stored, never a copy of secret-bearing arguments (`payload`, above).
  // A card for an owner's page lives as long as the host's other cards unless a time was named; the wait on it ends at the call's own limit.
  const timeoutMs = opts.timeoutMs === undefined ? opts.ownerApproval ? DEFAULT_CARD_TTL_MS : 45_000 : opts.timeoutMs
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new ApprovalRefusal("invalid approval timeout; tool was not executed")
  const deadline = Date.now() + timeoutMs
  // An owner's page call stops waiting a little before its own limit, whichever way the request came to be asked, and the card stays for its yes.
  const retryable = opts.ownerApproval
  const detachWait = retryable !== undefined && retryable.waitUntil < deadline
  // Preview redaction uses field names; callers must not put secrets under unrelated names.
  const argsPreview = maskedPreview(args)
  const boundedPreview = JSON.stringify(argsPreview).length > 4000 ? "[preview too large]" : argsPreview
  // The wait loop is the shared one (`approvals/human-approval.ts`): this site
  // words its own exits and consumes the approval on its own terms.
  const outcome = await requestHumanApproval(opts.approvals, {
    kind: `app-tool:${appId}/${tool.id}`,
    target: appTarget(appId, tool.id),
    title: `Approve ${tool.name}`,
    appId,
    // The daemon runs the tool after the answer, so it can stop it; the app is the daemon's own mount.
    facts: {
      attested: true,
      source: { type: "app", id: appId, verified: true },
      control: "host",
      reason: ask ? "unknown" : userMode === undefined ? "declared-default" : "shared-rule",
      ...factsOf(gated),
    },
    ...(intakeOf(gated) ? { intake: intakeOf(gated)! } : {}),
    ...(resolved?.approver !== undefined ? { approver: resolved.approver } : {}),
    card: { tool: { name: tool.name, ...(tool.description ? { description: tool.description } : {}), ...(tool.metadata ? { metadata: tool.metadata } : {}) }, args },
    preview: { appId, toolId: tool.id, approval: tool.approval, args: boundedPreview },
    payload,
    expiresAt: new Date(deadline).toISOString(),
  }, requester, { deadline: detachWait ? retryable.waitUntil : deadline, signal: opts.signal, leavePending: detachWait })
  if (outcome.outcome === "expired") throw new ApprovalRefusal("approval timed out; tool was not executed", outcome.pending === true, opts.ownerApproval !== undefined && outcome.pending !== true)
  if (outcome.outcome === "cancelled") throw new ApprovalRefusal("approval cancelled; tool was not executed")
  if (outcome.outcome === "disappeared") throw new ApprovalRefusal("approval disappeared; tool was not executed")
  // A request that ended unanswered reads `expired`: for an owner's page that is the same timeout as above.
  if (outcome.outcome === "decided" && outcome.status !== "approved") throw new ApprovalRefusal(`approval ${outcome.status}; tool was not executed`, false, opts.ownerApproval !== undefined && outcome.status === "expired")
  // Recompute the digest from the arguments about to be passed to the driver.
  if (opts.ownerApproval) await recheckBeforeRunning(opts.ownerApproval.recheck, opts.signal)
  opts.approvals.consume(outcome.id, requester, { ...payload, inputHash: payloadSha256(args) })
  opts.onApproved?.(outcome.id)
  opts.onYes?.()
}
