/**
 * The one resolution every call site shares (AIP-7 §Rules, applied). A site
 * describes the call it is about to run; the gate says what happens to it.
 * The gate decides nothing by itself: it reads the rules, resolves, looks for
 * an approval the call may use, and hands back one of five outcomes.
 */

import type { ApprovalHostFacts } from "../classification.js"
import type { RequestIntake } from "../request-intake/admit.js"
import type { PolicyCall, PolicySource, RuleReport, Verdict } from "../rules/types.js"

export type GateSite = "app" | "imported" | "harness" | "daemon" | "created-tool" | "workflow"

export interface GateCall extends PolicyCall {
  site: GateSite
  /** The session making the call. Absent: nobody the daemon can name, so an unknown agent, never the owner. */
  sessionId?: string
  /** The id of a session behind this call that is gone: the agent stays unidentified for the rules, but approvals are looked for, held and used in that session's name, never the operator's, and no exception is offered. */
  unidentified?: string
  /** The exact content a request about this call pins. It is hashed like any payload, so an approval binds this call. */
  payload: unknown
  /** The path that exists today already refuses the call (a `deny` of hooks.json). An exception can lift it. */
  hookDeny?: { rule: string }
  /** A rule may only tighten this call (a created tool is always asked): `deny` applies, `allow` and `ask` do not. */
  hardenOnly?: true
  /** The tool is declared `access: "approve"`: a person is asked on every call. A rule may still refuse it; no rule and no default lets it through unasked. */
  alwaysAsk?: true
  /** The verdict of a named policy, read when a tool declares `policy:<ref>`. */
  policyVerdict?: (ref: string) => Promise<Verdict | undefined>
  /** Only look at what the call would get: nothing is remembered, no approval is looked for or used, no request is offered. */
  peek?: true
  /** Nothing written names this call and no `"*"` was written: the site keeps its own path instead of the default `ask`. */
  pathWithoutRule?: true
  /** Already minted by the daemon for this call (a second check of the same call hands it on). */
  operationId?: string
}

/** What a refused call returns to the agent: stable, and enough to ask for an exception. */
export interface GateRefusal {
  /** `rule_denied`, `hook_denied`, `explicit_denial`, `unknown_space`, or `refused_content` (a human already said no to this content). */
  code: "rule_denied" | "hook_denied" | "explicit_denial" | "unknown_space" | "refused_content"
  target: string
  /** The rule that refused, `<layer>:<pattern>` or `hooks.json:<id>`. */
  rule?: string
  ruleIds: string[]
  /** No exception and no layer changes it. */
  final: boolean
  /** Who may admit an exception, or `none` (the door is closed). */
  exception: "none" | string[]
  message: string
  /** The ready request: call `approval_request` with this input. Absent when the refusal is final or closed. */
  request?: { tool: "approval_request"; input: { exception: { refusal: string } } }
}

export interface GateOpen {
  facts: Pick<ApprovalHostFacts, "reason" | "policyRuleId" | "responders" | "reading">
  intake: RequestIntake
}

export type GateDecision = { operationId: string; reports: RuleReport[]; /** Which copy of the rules the answer rests on (`PolicySource`): only `sealed` is the rules a proven human sealed. */ source?: PolicySource } & (
  /** No written rule applies, or no block exists: the site keeps the path it follows today. */
  | { kind: "path" }
  /** A rule allows the call. The site still asks if its own control asked. */
  | { kind: "pass"; ruleIds: string[] }
  /** An approval the call may use already exists (a voluntary request, an exception). The site consumes it. */
  | { kind: "approved"; id: string; /** The approval is an exception that lifted a `deny`, not an ordinary yes. */ exception?: true }
  /** Open this request, wait for it. */
  | { kind: "ask"; open: GateOpen; /** The question comes only from the `"*"` fallback or a default, read in the sealed rules: no rule names this target, by name or by prefix. */ fromDefaults?: true }
  | { kind: "refuse"; refusal: GateRefusal }
)
