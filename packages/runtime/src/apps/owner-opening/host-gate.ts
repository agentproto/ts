/**
 * A host tool called with an owner session key is judged for the subject `owner-opening:<account>` before it runs: the action gate, then the
 * written approval rules (a deny rule refuses it), and anything that would ask a person for a yes is refused instead. The key adds no right and
 * never asks anyone. Only this caller goes through here; a page call keeps its own path (`dispatchDaemonToolFor`).
 */

import { installedCallGate, type GateCall } from "../../approvals/call-gate/index.js"
import { needsNativeApproval } from "../../approvals/native-approval/index.js"
import { installedActionGate } from "../../permissions/action-gate.js"
import { nativeTarget } from "../../permissions/target-id.js"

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
