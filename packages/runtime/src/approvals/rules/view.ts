/**
 * The read side of the sealed rules, one row per rule, and the preview "what would happen for this agent and this tool".
 * Nothing here writes, opens a request, keeps a count or leaves a trace: it reads the rules and asks the same gate the calls go through.
 */

import { canonicalOperatorRef } from "../../sessions/operator.js"
import { createCallGate, type LoadedRules } from "../call-gate/gate.js"
import type { AssessCall, GateAssessment, GateDecision } from "../call-gate/types.js"
import { evaluateCondition, factsReadBy, type Condition, type FactName, type Facts, type Truth } from "./conditions.js"
import { agentLayerKey } from "./parse.js"
import { patternMatches } from "./pattern.js"
import type { SealRead } from "./seal.js"
import type { AgentIdentity, ExceptionSpec, Layer, ParsedRules, Verdict, ResponderStep, RulesInput, RuleReport } from "./types.js"

/** What is known about who wrote the rules. A seal keeps one author and one date for the whole block, never one per rule. */
export type RulesProvenance =
  | { state: "sealed"; author: string; channel: string; sealedAt: string; hash: string; perRule: "unknown" }
  | { state: "absent" }
  | { state: "corrupt"; reason: string }

/**
 * How the condition of a rule reads for the facts at hand: `true` (it holds), `false` (it does not) or `unknown`, a
 * fact this reader had no value for. An `allow` whose condition is unknown does not apply.
 */
export interface ConditionReading {
  truth: Truth
  /** The facts the condition reads. */
  reads: FactName[]
  /** Those this reader had no value for. */
  unknown: FactName[]
}

/** One reading of a rule's condition, or `undefined` for a rule that has none. */
export const conditionReading = (when: Condition | undefined, facts: Facts): ConditionReading | undefined => {
  if (when === undefined) return undefined
  const reads = factsReadBy(when)
  const unknown = reads.filter(name => facts[name] === undefined || facts[name] === null)
  return { truth: evaluateCondition(when, facts), reads, unknown }
}

export interface RuleRow {
  /** `<layer>:<pattern>`, the name the gate gives a rule it retains. */
  id: string
  layer: { name: string; kind: Layer["kind"]; extends?: string }
  /** The pattern as written. */
  target: string
  /** False for a space this reader does not know: kept as written, never applied. */
  understood: boolean
  verdict: Verdict
  /** The responders written on this rule itself; absent: the rule has none of its own (the layer's, or the default, answer). */
  responders?: ResponderStep[]
  exception?: ExceptionSpec
  timeoutMs?: number
  /** The condition of an entry of a list: every entry of a list is a row of its own, under the same id. */
  when?: Condition
  /** Whether that condition holds for the facts this reader had; see {@link ConditionReading}. */
  condition?: ConditionReading
  /** An entry of a list: a draft gesture neither edits nor removes it. */
  listed?: true
  /** Why the rule cannot be read; `verdict` is then only what its calls get at least. */
  rejected?: string
  /** Read from an older `tools.modes` setting, not written as a rule. */
  legacy?: true
  /** Not recorded per rule: the seal keeps its author and date for the whole block. Never deduced. */
  author: "unknown"
  writtenAt: "unknown"
}

export interface LayerRow {
  name: string
  kind: Layer["kind"]
  extends?: string
  /** The `"*"` verdict of the layer, when written. */
  star?: Verdict
  responders?: ResponderStep[]
  exception?: ExceptionSpec
}

/** A rule written by hand in the configuration, outside the seal, with the effect it really has. */
export interface HandWrittenRow extends Pick<RuleRow, "id" | "layer" | "target" | "understood" | "verdict" | "legacy" | "when" | "condition" | "rejected"> {
  /** What it does at the gate: nothing, asks the owner, refuses, or is kept as written and not applied. Responders and exceptions written on it are ignored by the gate, so they are not shown. */
  effectKind: "none" | "ask" | "deny" | "ignored"
  effect: string
}

export interface RulesView {
  provenance: RulesProvenance
  layers: LayerRow[]
  rules: RuleRow[]
  /** Rules in the configuration that are not (or no longer) the sealed ones. Shown apart: they never loosen anything. */
  handWritten: { state: "none" } | { state: "unreadable"; reason: string } | { state: "rules"; rules: HandWrittenRow[] }
  reports: RuleReport[]
  /** Whether the gate can read the rules at all: when it cannot, it asks the owner whatever the rows below say. */
  state: { configuration: "readable" | "unreadable"; sealMissing: boolean; words: string[] }
}

const layerRowOf = (l: Layer): LayerRow => ({
  name: l.name, kind: l.kind, ...(l.extends !== undefined ? { extends: l.extends } : {}),
  ...(l.star !== undefined ? { star: l.star } : {}),
  ...(l.approver !== undefined ? { responders: l.approver } : {}),
  ...(l.exception !== undefined ? { exception: l.exception } : {}),
})

function rowsOf(rules: ParsedRules, facts: Facts): { layers: LayerRow[]; rules: Omit<RuleRow, "author" | "writtenAt">[] } {
  const layers: LayerRow[] = []
  const out: Omit<RuleRow, "author" | "writtenAt">[] = []
  for (const l of rules.layers.values()) {
    layers.push(layerRowOf(l))
    for (const r of l.rules) {
      const condition = conditionReading(r.when, facts)
      out.push({
        id: `${l.name}:${r.pattern.text}`,
        layer: { name: l.name, kind: l.kind, ...(l.extends !== undefined ? { extends: l.extends } : {}) },
        target: r.pattern.text, understood: r.pattern.understood, verdict: r.decision,
        ...(r.approver !== undefined ? { responders: r.approver } : {}),
        ...(r.exception !== undefined ? { exception: r.exception } : {}),
        ...(r.timeoutMs !== undefined ? { timeoutMs: r.timeoutMs } : {}),
        ...(r.legacy ? { legacy: true as const } : {}),
        ...(r.listed ? { listed: true as const } : {}),
        ...(r.when !== undefined ? { when: r.when } : {}),
        ...(condition !== undefined ? { condition } : {}),
        ...(r.rejected !== undefined ? { rejected: r.rejected } : {}),
      })
    }
  }
  return { layers, rules: out }
}

/** What an unsealed rule really does at the gate: it can only tighten a call, never allow it, and the owner answers. */
const effectOf = (r: { verdict: Verdict; target: string; understood: boolean; rejected?: string }): Pick<HandWrittenRow, "effectKind" | "effect"> =>
  r.rejected !== undefined ? { effectKind: r.verdict === "deny" ? "deny" : "ask", effect: "cannot be read: the calls it names are asked, or refused when it says `deny`" }
  : !r.understood ? { effectKind: "ignored", effect: "kept as written, not applied: its space is not known to this reader" }
  : r.verdict === "allow" ? { effectKind: "none", effect: "none: an unsealed `allow` never lets a call through" }
  : r.verdict === "notify" ? { effectKind: "none", effect: "none: an unsealed `notify` is ignored, a session never writes itself one" }
  : r.target === "*" ? { effectKind: "none", effect: "none: a `*` of the unsealed copy is not read; only a rule that names the call applies" }
  : r.verdict === "ask" ? { effectKind: "ask", effect: "asks the owner for a call it names, when the sealed rules would let it through" }
  : { effectKind: "deny", effect: "refuses a call it names, when the sealed rules would let it through; the owner may admit an exception" }

const handWrittenOf = (r: Omit<RuleRow, "author" | "writtenAt">): HandWrittenRow => ({
  id: r.id, layer: r.layer, target: r.target, understood: r.understood, verdict: r.verdict, ...(r.legacy ? { legacy: true as const } : {}),
  ...(r.when !== undefined ? { when: r.when } : {}), ...(r.condition !== undefined ? { condition: r.condition } : {}),
  ...(r.rejected !== undefined ? { rejected: r.rejected } : {}), ...effectOf(r),
})

/** The sealed rules, one row each, with what the seal says about who wrote them and what the configuration holds beside them. */
export function rulesView(
  snapshot: { loaded: LoadedRules | "unreadable"; seal: SealRead },
  /** The facts this reader has; absent, every fact a condition names reads as unknown. */
  facts: Facts = {},
): RulesView {
  const { loaded, seal } = snapshot
  const unreadable = loaded === "unreadable"
  const input: RulesInput = unreadable ? { sealed: { state: "absent" }, unsealed: { state: "absent" } } : loaded.input
  const sealMissing = !unreadable && loaded.sealMissing
  const words = [
    ...(unreadable ? ["the configuration cannot be read: the gate asks the owner instead of reading it as no rules, and the rows below are empty because nothing could be read"] : []),
    ...(sealMissing ? ["the rules seal is gone, or cannot be read, while the journal keeps the trace of sealed rules: the gate asks the owner for anything looser than a refusal, whatever the rows below say"] : []),
  ]
  const provenance: RulesProvenance =
    seal.kind === "ok" ? { state: "sealed", author: seal.seal.author, channel: seal.seal.channel, sealedAt: seal.seal.sealedAt, hash: seal.seal.hash, perRule: "unknown" }
    : seal.kind === "corrupt" ? { state: "corrupt", reason: seal.reason }
    : { state: "absent" }
  const sealed = input.sealed.state === "ok" ? rowsOf(input.sealed.rules, facts) : { layers: [], rules: [] }
  const loose = input.unsealed
  return {
    provenance,
    layers: sealed.layers,
    rules: sealed.rules.map(r => ({ ...r, author: "unknown" as const, writtenAt: "unknown" as const })),
    handWritten:
      loose.state === "ok" ? { state: "rules", rules: rowsOf(loose.rules, facts).rules.map(handWrittenOf) }
      : loose.state === "unreadable" ? { state: "unreadable", reason: loose.reason }
      : { state: "none" },
    reports: input.reports ?? [],
    state: { configuration: unreadable ? "unreadable" : "readable", sealMissing, words },
  }
}

/**
 * The rules that name this call and carry a condition, with whether it holds: what an explanation has to tell apart
 * from the rules a call simply does not have. Both copies are read; nothing is decided here.
 */
export function conditionReadings(
  rules: RulesInput,
  call: { target: string; category?: string | undefined; matchString?: string | undefined; input?: Record<string, unknown> | undefined },
  facts: Facts,
): Array<{ id: string; copy: "sealed" | "unsealed"; verdict: Verdict; condition: ConditionReading }> {
  const subject = {
    key: call.target,
    ...(call.category !== undefined ? { category: call.category } : {}),
    ...(call.matchString !== undefined ? { matchString: call.matchString } : {}),
    ...(call.input !== undefined ? { input: call.input } : {}),
  }
  const out: Array<{ id: string; copy: "sealed" | "unsealed"; verdict: Verdict; condition: ConditionReading }> = []
  const copies = [["sealed", rules.sealed], ["unsealed", rules.unsealed]] as const
  for (const [copy, state] of copies) {
    if (state.state !== "ok") continue
    for (const layer of state.rules.layers.values()) {
      for (const rule of layer.rules) {
        const condition = conditionReading(rule.when, facts)
        if (condition === undefined || !patternMatches(rule.pattern, subject)) continue
        out.push({ id: `${layer.name}:${rule.pattern.text}`, copy, verdict: rule.decision, condition })
      }
    }
  }
  return out
}

/** The key of an agent as a person names it (`drafter`) or as an operator reference (`operator:drafter`); undefined when it names nobody. */
export function operatorOfAgentName(name: string): string | undefined {
  const raw = name.trim()
  return canonicalOperatorRef(raw.startsWith("operator:") || raw.startsWith("ws://") ? raw : `operator:${raw}`)
}

export interface AgentPreview {
  agent: string
  /** The agent is read as proved, and as launched by nobody: an agent this reader cannot tell about is not previewed. */
  assumed: string[]
  /** What depends on a real session and is therefore NOT in this preview. */
  notForeseen: string[]
  /** Whether a rule is written for this agent's own layer, sealed or not; `"unknown"` when the rules could not be read in full (configuration unreadable, seal missing or unreadable). */
  noOwnRule: boolean | "unknown"
  /** Said in words when `noOwnRule`: the verdict is the common one. */
  note?: string
  decision: PreviewDecision
  reports: RuleReport[]
}

export type PreviewDecision =
  /** `notice`: the call goes through and a notice is written (`notify`). */
  | { kind: "pass"; ruleIds: string[]; notice?: true }
  | { kind: "refuse"; code: string; rule?: string; ruleIds: string[]; final: boolean; exception: "none" | string[] }
  | { kind: "ask"; responders: string[]; fromDefaults: boolean; reason: string; rule?: string }
  | { kind: "path" }

export const ASSUMED = [
  "the agent is read as launched with its operator PROVED: for a session whose operator was named without proof, its own `allow` would have no effect, and its own `notify` would count only where it makes the answer stricter",
  "the agent is read as launched by nobody, with no launcher's rule above it",
]
export const NOT_FORESEEN = [
  "the launchers of a real session (a rule written for a launcher also holds its sub-agents)",
  "refusals a session inherits, its tool restrictions and its scope",
  "an approval or a refusal already given for a call, and what a session's own settings (hooks.json, permissionHold) do beside the rules",
  "a rules write a stop left half done: the gate finishes it before it reads, the preview writes nothing and reads the copy as it is (an unsealed copy can only tighten)",
]

const stepsText = (steps: ReadonlyArray<{ who?: string; all?: string[] }>): string[] => steps.map(s => s.who ?? `all(${(s.all ?? []).join(", ")})`)

/** How a decision of the gate reads, without the payload, the operation id or any value of the call. */
export function previewDecisionOf(d: GateDecision | GateAssessment): PreviewDecision {
  if (d.kind === "pass" || d.kind === "would-pass") return { kind: "pass", ruleIds: d.ruleIds, ...(d.verdict === "notify" ? { notice: true as const } : {}) }
  if (d.kind === "refuse") {
    const r = d.refusal
    return { kind: "refuse", code: r.code, ...(r.rule !== undefined ? { rule: r.rule } : {}), ruleIds: r.ruleIds, final: r.final, exception: r.exception }
  }
  if (d.kind === "ask") {
    const f = d.open.facts
    return { kind: "ask", responders: stepsText(f.responders ?? []), fromDefaults: d.fromDefaults === true, reason: f.reason ?? "", ...(f.policyRuleId !== undefined ? { rule: f.policyRuleId } : {}) }
  }
  return { kind: "path" }
}

/**
 * What the gate would say for an agent named by its operator and a call, asked of the real gate with `peek`: nothing is remembered, no approval is looked
 * for or used, no request is offered, and the gate here has no journal, no counter and no engine to leave a trace in.
 */
export async function previewForAgent(opts: {
  operator: string
  /** What the gate reads now (`readRulesNow`): the rules, whether the seal is missing, or `unreadable`. */
  loaded: LoadedRules | "unreadable"
  call: Omit<AssessCall, "site" | "payload" | "peek">
}): Promise<AgentPreview> {
  const agent: AgentIdentity = { operator: opts.operator }
  const gate = createCallGate({
    loadRules: async () => opts.loaded,
    chainOf: () => ({ agent, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: () => undefined,
  })
  const decision = await gate.check({ ...opts.call, site: "daemon", payload: null, peek: true, sessionId: PREVIEW_SESSION })
  const loadedRules = opts.loaded === "unreadable" ? undefined : opts.loaded
  const rules = loadedRules?.input
  const key = agentLayerKey(opts.operator) ?? ""
  const complete = rules !== undefined && !loadedRules!.sealMissing && rules.sealed.state !== "unreadable" && rules.unsealed.state !== "unreadable"
  const has = (r: RulesInput["sealed"] | RulesInput["unsealed"]): boolean => r.state === "ok" && r.rules.layers.has(key)
  const own = rules !== undefined && (has(rules.sealed) || has(rules.unsealed))
  // The "common answer" is said only when it is known to be true: nothing unreadable, and the decision is not the agent's own rule.
  const common = complete && !own
  return {
    agent: opts.operator, assumed: ASSUMED, notForeseen: NOT_FORESEEN,
    noOwnRule: complete ? !own : own ? false : "unknown",
    ...(common ? { note: "no rule of its own for this agent: the answer is the common one (defaults, the shared layers, the `*` of defaults)" } : {}),
    decision: previewDecisionOf(decision), reports: decision.reports,
  }
}

/** A session id the gate is asked about; the preview's `chainOf` ignores it, and no row of any registry carries it. */
const PREVIEW_SESSION = "preview:agent"
