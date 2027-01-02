/**
 * The one resolution every call site shares (AIP-7 §Rules, applied). A site
 * describes the call it is about to run; the gate says what happens to it.
 * The gate decides nothing by itself: it reads the rules, resolves, looks for
 * an approval the call may use, and hands back one of five outcomes.
 *
 * Two answers, told apart by type. For a call about to run, `check` answers a
 * `pass`: it goes through, and the notice of a `notify` is already written. For
 * a call marked `look` or `peek` it answers `would-pass` instead, never `pass`,
 * so nothing can run on it.
 */

import type { ApprovalControl, ApprovalHostFacts, ApprovalSource } from "../classification.js"
import type { RequestIntake } from "../request-intake/admit.js"
import type { RequestClass } from "../request-intake/lookup.js"
import type { Facts } from "../rules/conditions.js"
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
  /** The facts the host read for this call (`server.identity`, and no other). A caller, a header or the server never fills them. */
  facts?: Facts
  /** The path that exists today already refuses the call (a `deny` of hooks.json). An exception can lift it. */
  hookDeny?: { rule: string }
  /** A rule may only tighten this call (a created tool is always asked): `deny` applies, `allow` and `ask` do not. */
  hardenOnly?: true
  /** The tool is declared `access: "approve"`: a person is asked on every call. A rule may still refuse it; no rule and no default lets it through unasked. */
  alwaysAsk?: true
  /** The verdict of a named policy, read when a tool declares `policy:<ref>`. */
  policyVerdict?: (ref: string) => Promise<Verdict | undefined>
  /** Only an {@link AssessCall} looks or peeks: a call that is about to run never does. */
  peek?: never
  look?: never
  /** What a card and its preview show of this call, when `input` is not it. Rules still match on `input`, and the payload is what binds the call. */
  presented?: unknown
  /** What a notice shows of this call, when `input` is not it. Masked and cut before it is kept. */
  shown?: unknown
  /** The payload does not tell this call apart from another one (the input is not known): its notice is never grouped. */
  incomparable?: true
  /** Nothing written names this call and no `"*"` was written: the site keeps its own path instead of the default `ask`. */
  pathWithoutRule?: true
  /** Already minted by the daemon for this call (a second check of the same call hands it on). */
  operationId?: string
  /** Narrows which approval already given lets this call through, read on the stored record. One it rejects is neither used nor consumed. */
  acceptApproval?: (approval: { class: RequestClass; control?: ApprovalControl; source?: ApprovalSource }) => boolean
  /** No exception could let this call through, so a refusal offers none. */
  noException?: true
  /** A message channel only links the card of a held call to the approval page: its own text may cut it. */
  pageOnly?: true
}

/** A look at a call that is not (or not yet) let through. */
export type AssessCall = Omit<GateCall, "peek" | "look"> & (
  /** Only look at what the call would get: nothing is remembered, no approval is looked for or used, no request is offered. */
  | { peek: true; look?: true }
  /** Read it as a real call (approvals are looked for, a refusal is remembered), without letting it through: no notice is written. */
  | { look: true; peek?: true }
)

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
  facts: Pick<ApprovalHostFacts, "reason" | "policyRuleId" | "responders" | "reading" | "source">
  intake: RequestIntake
}

interface GateDecisionBase { operationId: string; reports: RuleReport[]; /** Which copy of the rules the answer rests on (`PolicySource`): only `sealed` is the rules a proven human sealed. */ source?: PolicySource; /** The facts read, as the answer read them: a call is sent only on the connection they describe. */ facts?: Facts }

/** The verdicts that let a call through. */
export type PassVerdict = Extract<Verdict, "allow" | "notify">

/** What both doors answer the same way. */
type HeldOrRefused = GateDecisionBase & (
  /** No written rule applies, or no block exists: the site keeps the path it follows today. */
  | { kind: "path" }
  /** An approval the call may use already exists (a voluntary request, an exception). The site consumes it. */
  | { kind: "approved"; id: string; /** The approval is an exception that lifted a `deny`, not an ordinary yes. */ exception?: true }
  /** Open this request, wait for it. */
  | { kind: "ask"; open: GateOpen; /** The question comes only from the `"*"` fallback or a default, read in the sealed rules: no rule names this target, by name or by prefix. */ fromDefaults?: true }
  | { kind: "refuse"; refusal: GateRefusal }
)

export type GateDecision =
  | HeldOrRefused
  /** A rule lets the call through (`notify`: its notice is written). The site still asks if its own control asked. */
  | (GateDecisionBase & { kind: "pass"; verdict: PassVerdict; ruleIds: string[] })

export type GateAssessment =
  | HeldOrRefused
  /** A rule would let the call through. Nothing was written: nothing may run on this answer. */
  | (GateDecisionBase & { kind: "would-pass"; verdict: PassVerdict; ruleIds: string[] })
