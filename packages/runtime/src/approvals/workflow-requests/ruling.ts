/**
 * What the written rules say about one workflow approval step (target `workflow:<workflow>/<step>`).
 *
 * The step is parked whatever the rules say; the ruling only decides what happens next:
 * - `allow`: only an `allow` rule that NAMES a workflow target (the exact step, or `workflow:<id>/*`) approves a step. A broad
 *   `allow` (the `"*"` fallback, a default, a whole category) never does: the step stays parked and is asked as it always was.
 * - `refuse`: any `deny`, broad or not, rejects the step (its reject branch runs). No exception is offered for a step.
 * - `ask`: the request names the responders of the rule, and both doors enforce them.
 * - `none`: no rule applies; the step behaves as without rules.
 * - `unreadable`: the rules could not be read; the request is for the owner alone, never approved.
 */

import { workflowTarget } from "../../permissions/target-id.js"
import type { CallGate } from "../call-gate/gate.js"
import type { GateOpen } from "../call-gate/types.js"

export type StepRuling =
  | { kind: "none" }
  | { kind: "allow"; rule: string }
  | { kind: "refuse"; rule?: string; message: string }
  | { kind: "ask"; open: GateOpen; rule?: string }
  | { kind: "unreadable" }

/** `<layer>:<pattern>` names a workflow target when the pattern starts with `workflow:` and is more than a wildcard. */
export function namesWorkflowTarget(ruleId: string): boolean {
  const at = ruleId.indexOf("workflow:")
  if (at < 0) return false
  const rest = ruleId.slice(at + "workflow:".length)
  return rest !== "" && !/^\*+$/.test(rest)
}

export async function rulingOf(gate: CallGate | undefined, step: { workflowId: string; stepId: string; runId: string; sessionId?: string }): Promise<StepRuling> {
  if (gate === undefined) return { kind: "none" }
  try {
    const target = workflowTarget(step.workflowId, step.stepId)
    const d = await gate.check({
      site: "workflow", target, payload: { runId: step.runId, workflowId: step.workflowId, stepId: step.stepId },
      pathWithoutRule: true, peek: true, ...(step.sessionId !== undefined ? { sessionId: step.sessionId } : {}),
    })
    switch (d.kind) {
      case "refuse": return { kind: "refuse", ...(d.refusal.rule !== undefined ? { rule: d.refusal.rule } : {}), message: d.refusal.message }
      case "ask": return { kind: "ask", open: d.open, ...(d.open.facts.policyRuleId !== undefined ? { rule: d.open.facts.policyRuleId } : {}) }
      case "pass": return d.ruleIds.length > 0 && d.ruleIds.every(namesWorkflowTarget) ? { kind: "allow", rule: d.ruleIds[0]! } : { kind: "none" }
      default: return { kind: "none" }
    }
  } catch {
    return { kind: "unreadable" }
  }
}
