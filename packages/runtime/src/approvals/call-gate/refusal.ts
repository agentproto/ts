/** The refusal a gated call returns, in one stable shape for every site. */

import type { ExceptionSpec, PolicyResolution, ResponderStep } from "../rules/types.js"
import type { GateRefusal } from "./types.js"

const labelOf = (step: ResponderStep): string => ("all" in step ? `all(${step.all.join(", ")})` : step.who)

export function exceptionLabels(spec: ExceptionSpec | undefined): "none" | string[] {
  if (spec === "none") return "none"
  return (spec ?? [{ who: "owner" }]).map(labelOf)
}

export function buildRefusal(input: {
  code: GateRefusal["code"]
  target: string
  rule?: string
  ruleIds?: string[]
  final: boolean
  exception: ExceptionSpec | undefined
  refusalId?: string
}): GateRefusal {
  const exception = input.final ? "none" : exceptionLabels(input.exception)
  const closed = exception === "none"
  const by = input.rule !== undefined ? ` by rule "${input.rule}"` : input.code === "unknown_space" ? " (a target space this daemon does not know)" : ""
  const tail = input.final
    ? "No exception is possible."
    : closed
      ? "This rule admits no exception."
      : input.refusalId !== undefined
        ? `To ask for an exception, call approval_request with {"exception":{"refusal":"${input.refusalId}"}}; it goes to ${exception.join(", then ")}.`
        : ""
  const request = !closed && input.refusalId !== undefined
    ? { tool: "approval_request" as const, input: { exception: { refusal: input.refusalId } } }
    : undefined
  return {
    code: input.code, target: input.target, ...(input.rule !== undefined ? { rule: input.rule } : {}),
    ruleIds: input.ruleIds ?? (input.rule !== undefined ? [input.rule] : []), final: input.final, exception,
    message: `${input.target} is refused${by}; nothing was run. ${tail}`.trim(),
    ...(request ? { request } : {}),
  }
}

/** Why a resolution refused, for a `refusal` source or a `deny` verdict. */
export function codeOfResolution(r: PolicyResolution): GateRefusal["code"] {
  return r.refusal ?? "rule_denied"
}

/** An error a site throws: the sentence for a person, the structure for a caller that reads it. */
export class CallGateRefusal extends Error {
  constructor(readonly refusal: GateRefusal) {
    super(refusal.message)
    this.name = "CallGateRefusal"
  }
}

/** The JSON an MCP tool returns for a refused call. */
export function refusalResult(refusal: GateRefusal): { isError: true; content: Array<{ type: "text"; text: string }> } {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: refusal.code, ...refusal }) }] }
}
