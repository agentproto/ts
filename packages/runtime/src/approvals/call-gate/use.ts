/** What a site takes from a decision to open its own request and to say what happened. */

import type { ApprovalHostFacts } from "../classification.js"
import type { RequestIntake } from "../request-intake/admit.js"
import type { GateDecision } from "./types.js"

/**
 * The intake of the request a site opens. Only a call a rule resolved carries one: a call that follows the path
 * it follows today (no block) opens exactly the request it always did. The operation is the call's own, so a
 * second check of the same call (the action gate asked, the rules asked) lands on one request.
 */
export function intakeOf(g: GateDecision | undefined): RequestIntake | undefined {
  if (g === undefined) return undefined
  if (g.kind === "ask") return g.open.intake
  if (g.kind === "pass") return { operationId: g.operationId, reuse: true, enforceRefusal: true }
  return undefined
}

/** The facts the rule adds to the request (who answers, which rule, why). */
export function factsOf(g: GateDecision | undefined): Pick<ApprovalHostFacts, "reason" | "policyRuleId" | "responders"> {
  return g?.kind === "ask" ? g.open.facts : {}
}

/** The one journal line of a call a written rule let through (`allow`, or `notify`). A default that allows (no rule) is as silent as it always was. */
export function logPass(log: ((line: string) => void) | undefined, target: string, g: Extract<GateDecision, { kind: "pass" }>): void {
  if (g.ruleIds.length === 0) return
  ;(log ?? console.log)(`[call-gate] ${g.verdict} target=${target} rule=${g.ruleIds.join(",")} op=${g.operationId}`)
}
