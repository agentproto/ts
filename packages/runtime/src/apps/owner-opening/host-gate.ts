/**
 * A host tool called with an owner session key is judged for the subject `owner-opening:<account>` before it runs: the action gate, then the
 * written approval rules (a deny rule refuses it), and anything that would ask a person for a yes is refused instead. The key adds no right and
 * never asks anyone. Only this caller goes through here; a page call keeps its own path (`dispatchDaemonToolFor`).
 */

import { planPresentation, type PlanSummary } from "./plan-card.js"
import { installedCallGate, type GateCall } from "../../approvals/call-gate/index.js"
import { nativeApprovalMode, needsNativeApproval } from "../../approvals/native-approval/index.js"
import { installedActionGate } from "../../permissions/action-gate.js"
import { nativeTarget } from "../../permissions/target-id.js"
import { OWNER_PAGE_ALWAYS_ASK } from "./closed-set.js"
import { recheckBeforeRunning, type RecheckBeforeRun } from "../call-seams.js"

/** A fixed word for the audit line when the call must not run, or undefined when it may. */
export async function ownerHostToolRefusal(tool: string, args: Record<string, unknown>, subject: string): Promise<string | undefined> {
  const action = installedActionGate()?.decide({ site: "native", tool: `agentproto/${tool}`, callerSessionId: undefined, readOnlyHint: true })
  if (action !== undefined && action.verdict !== "allow") return "host_gate_action"
  const gate = installedCallGate()
  if (gate === undefined) return undefined
  const call: GateCall = {
    site: "daemon", target: nativeTarget(tool), payload: { tool, args }, declaredDefault: "auto", unidentified: subject, input: args,
    ...(needsNativeApproval(tool) ? { alwaysAsk: true as const } : {}),
  }
  const verdict = await gate.check(call)
  // `pass`: a rule allows it. `path`: no rule speaks, the site follows its own path (a host read runs). `refuse`: a rule says no. `ask` and `approved`: a person
  // would be asked (or an earlier yes would be used): the owner's key never asks and never spends a yes.
  if (verdict.kind === "pass" || verdict.kind === "path") return undefined
  return verdict.kind === "refuse" ? "host_gate_rule" : "host_gate_needs_approval"
}

export class OwnerHostCallRefusal extends Error {
  constructor(readonly errorCode: "approval_required" | "approval_pending" | "call_failed") {
    super(errorCode)
  }
}

/** Use the native call gate on the exact payload the page dispatcher sends. */
export async function authorizeOwnerPageHostTool(input: {
  tool: string; args: Record<string, unknown>; readOnly: boolean; signal: AbortSignal; recheck: RecheckBeforeRun; scope: string; waitUntil: number
  /** What an install plan will install, named on the card: its token alone says nothing. */
  plan?: PlanSummary
}): Promise<void> {
  const { tool, args, readOnly, signal, recheck } = input
  const action = installedActionGate()?.decide({ site: "native", tool: `agentproto/${tool}`, callerSessionId: undefined, readOnlyHint: readOnly })
  if (action?.verdict === "deny") throw new OwnerHostCallRefusal("call_failed")
  // The preview call of an install never gets here (the page dispatcher answers it before dispatching); a call that does is the install itself.
  const alwaysAsk = action?.verdict === "ask" || OWNER_PAGE_ALWAYS_ASK.has(tool) || (needsNativeApproval(tool) && nativeApprovalMode() === "enforce")
  const gate = installedCallGate()
  if (gate === undefined) {
    if (alwaysAsk) throw new OwnerHostCallRefusal("approval_required")
    await recheckBeforeRunning(recheck, signal)
    return
  }
  const shownPlan = input.plan === undefined ? undefined : planPresentation(input.plan, args)
  const call: GateCall = {
    site: "daemon", target: nativeTarget(tool), payload: { tool, args, ...(shownPlan === undefined ? {} : { plan: shownPlan }) },
    ...(shownPlan === undefined ? {} : { presented: { plan: shownPlan }, shown: { plan: shownPlan } }),
    unidentified: `owner-opening:${input.scope}`, input: args, declaredDefault: "auto",
    ...(alwaysAsk ? { alwaysAsk: true } : {}),
    acceptApproval: approval => approval.class !== "exception",
  }
  const verdict = await gate.check(call)
  if (signal.aborted) throw new OwnerHostCallRefusal("call_failed")
  if (verdict.kind === "refuse") throw new OwnerHostCallRefusal("call_failed")
  let approvalId: string | undefined
  if (verdict.kind === "approved") {
    approvalId = verdict.id
  } else if (verdict.kind === "ask") {
    const held = await gate.hold(call, verdict, { signal, waitUntil: input.waitUntil, deferConsumption: true })
    if (!held.allow) throw new OwnerHostCallRefusal(held.pending ? "approval_pending" : "approval_required")
    approvalId = held.approvalId
    if (!approvalId) throw new OwnerHostCallRefusal("approval_required")
  } else if (alwaysAsk) {
    throw new OwnerHostCallRefusal("approval_required")
  }
  await recheckBeforeRunning(recheck, signal)
  if (approvalId !== undefined) gate.consume(approvalId, call.unidentified, call.payload)
}
