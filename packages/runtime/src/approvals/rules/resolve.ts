/**
 * `resolvePolicy`: the one resolution of AIP-7 §Rules, a pure function.
 *
 * Reading the configuration, the sealed copy and the sessions registry is the
 * caller's job (`source.ts`, `explain.ts`); this file only computes. The five
 * steps run in order: (1) a refusal the host already holds, (2) an agent the
 * daemon cannot name, (3) the written rules, (4) the default the tool
 * declares, (5) `"*"`.
 *
 * Two copies of the rules are looked at. The SEALED copy (written by a proven
 * human, see `seal.ts`) decides. An UNSEALED block (anything else: a
 * `config_set`, a file edit, an anonymous call) is only allowed to make a
 * call STRICTER: it is resolved too, and kept only when its verdict is
 * stricter than the sealed one for this call, or of the same rank when the
 * sealed answer is only the implied default (`ask` with no rule and no
 * written `"*"`) and the unsealed one is a written rule. It never picks a
 * responder, an exception or a timeout (the owner answers), a `notify` in it
 * is never read (a session never writes itself one), and it only
 * counts through a rule that names the call: its `"*"`, its declared-default
 * fallback and a lone `*` pattern are never read.
 *
 * `notify` lets the call through like `allow` and is barred wherever `allow`
 * is (a category only declared, a part that could not be read with certainty,
 * the own layer of an unproved operator), except that there it may still make
 * the result stricter: each subject is resolved with and without those rules,
 * and they count only when the result with them is stricter.
 *
 * Two things the CALLER of this function must do (the next PR wires them):
 *
 *   - An answer with `source: "unsealed-stricter"` and no seal is only the
 *     unsealed block's say. The caller must still combine it with today's
 *     path, the stricter of the two winning: today's path may refuse where the
 *     unsealed rule only asks.
 *   - A compound call answered `allow` must be judged on EVERY entry of
 *     `origins`, not on `origin` (the first one): a call that touches several
 *     subjects, or a command with several parts, is only as agent-written as
 *     its least agent-written entry.
 *
 * Nothing here knows an agent, an app or a person by name.
 */

import { evaluateCondition, withoutCheckoutFacts, type Facts, type Truth } from "./conditions.js"
import { comparePrecision, isUnknownSpace, isUnnameable, patternMatches, type PatternSubject } from "./pattern.js"
import { stricterUnderDoubt } from "./guard.js"
import { agentLayerKey, layerChain } from "./parse.js"
import { commandReadings } from "./readings.js"
import { splitCompound } from "./shell.js"
import { letsThrough, VERDICT_RANK as RANK } from "./types.js"
import type {
  AgentIdentity,
  DeclaredDefault,
  ExceptionSpec,
  Layer,
  ParsedRules,
  PolicyCall,
  PolicyReason,
  PolicyResolution,
  PolicySubjectInput,
  ResponderStep,
  Rule,
  RulesInput,
  OriginCopy,
  OriginEntry,
  RuleOrigin,
  RulesState,
  Verdict,
} from "./types.js"

const OWNER: ResponderStep[] = [{ who: "owner" }]

export interface PolicyInput {
  /** The agent that makes the call, as attested. */
  agent: AgentIdentity
  /** Its launchers, nearest first. */
  launchers?: AgentIdentity[]
  call: PolicyCall
  rules: RulesInput
  /** The facts the host read for this call. Absent: every fact is unknown. */
  facts?: Facts
  deps?: {
    /** The verdict of a named policy (`policy:<ref>` default). Absent or `undefined`: unreadable, `ask`. */
    policyVerdict?: (ref: string) => Verdict | undefined
  }
}

/** One answer for one subject. */
interface Answer {
  verdict: Verdict
  ruleId?: string
  reason: PolicyReason
  origin: RuleOrigin
  step: 1 | 2 | 3 | 4 | 5
  responders: ResponderStep[]
  exception?: ExceptionSpec
  timeoutMs?: number
  delegable: boolean
  /** The answer comes from an unsealed rule. */
  unsealed?: boolean
  /** The answer was raised by a rule of unknown condition or a rejected rule. */
  floor?: true
  /** The implicit `ask` of step 5: no rule names the call and no `"*"` was written. */
  implied?: true
  /** `allow` and `notify` rules of an agent whose operator was not proved, read as not written (rule ids, `<layer>:*` for a `"*"`). */
  ignoredOwnAllow?: string[]
  /** The answer comes from another reading of the command, not from the text as written. */
  reading?: { text: string; doubtful: boolean; via: string }
}

const rankOf = (a: Answer): number => RANK[a.verdict]
/** `next` replaces `chosen` when it is stricter, or, at the same rank, when `chosen` is only the implied default of AIP-7 and `next` is written, or when `next` was raised by an unreadable condition or rule that restricts who may let the call through. Between two other written answers the first (the nearest) stays. */
const supersedes = (next: Answer, chosen: Answer): boolean =>
  rankOf(next) > rankOf(chosen) ||
  (rankOf(next) === rankOf(chosen) && chosen.implied === true && next.implied !== true) ||
  (rankOf(next) === rankOf(chosen) && next.floor === true && chosen.floor !== true && ((next.verdict === "ask" && !next.delegable) || (next.exception === "none" && chosen.exception !== "none")))

function inherited<K extends "approver" | "exception">(chain: Layer[], from: number, key: K): Layer[K] {
  for (let i = from; i < chain.length; i += 1) {
    const value = chain[i]![key]
    if (value !== undefined) return value
  }
  return undefined
}

interface Mode {
  /** Unsealed copy: only explicit named rules, never responders. */
  explicit: boolean
  ignoreGlob: boolean
  /** The field conditions of `[field]` patterns are taken as met: the input is unknown. */
  ignoreField?: boolean
  /** Also read the `notify` rules that sit where an `allow` is barred. Their answer counts only when it is stricter. */
  barredNotify?: boolean
  facts: Facts
  /** A rule of unknown condition read as if its condition held, to know whether it would decide. */
  assume?: Rule
}

interface Candidate {
  rule: Rule
  layer: Layer
  index: number
}

function lookupKeys(subject: PolicySubjectInput): string[] {
  const keys = [subject.target]
  if (subject.action !== undefined) keys.push(`action:${subject.action}`)
  for (const policy of subject.policies ?? []) keys.push(`policy:${policy}`)
  return keys
}

function patternSubject(key: string, subject: PolicySubjectInput, input: PolicyCall["input"], match: string | undefined): PatternSubject {
  return { key, category: subject.category, categoryVerified: subject.categoryVerified, matchString: match, uncertain: subject.uncertain, input }
}

/** Whether a rule that sits where `allow` is barred is left out: always for an `allow`, for a `notify` unless this pass reads them. */
const barred = (verdict: Verdict, mode: Mode): boolean => letsThrough(verdict) && !(verdict === "notify" && mode.barredNotify === true)

/** A matching rule, with the verdict `allow` of an only-declared category never counted. */
function ruleMatches(rule: Rule, ps: PatternSubject, mode: Mode): boolean {
  if (mode.explicit && rule.pattern.toolKind === "any") return false
  if (!patternMatches(rule.pattern, ps, mode.ignoreGlob, mode.ignoreField === true)) return false
  if (rule.pattern.toolKind === "category" && ps.categoryVerified !== true && barred(rule.decision, mode)) return false
  // A part that could not be read with certainty is never recognised by an `allow`: a more precise one would hide the `deny` that may concern it.
  if (ps.uncertain !== undefined && barred(rule.decision, mode)) return false
  return true
}

function best(candidates: Candidate[], strictest = false): Candidate {
  // On an uncertain part the strictest rule counts, whatever its precision.
  const top = strictest ? Math.max(...candidates.map(c => RANK[c.rule.decision])) : 0
  return (strictest ? candidates.filter(c => RANK[c.rule.decision] === top) : candidates).reduce((a, b) => {
    const p = comparePrecision(a.rule.pattern.precision, b.rule.pattern.precision)
    if (p !== 0) return p > 0 ? a : b
    const v = RANK[a.rule.decision] - RANK[b.rule.decision]
    if (v !== 0) return v > 0 ? a : b
    return a.rule.pattern.text <= b.rule.pattern.text ? a : b
  })
}

function originOfRule(c: Candidate, ownKey: string | undefined): RuleOrigin {
  if (c.rule.legacy) return { kind: "legacy-setting" }
  if (c.layer.kind === "defaults") return { kind: "defaults" }
  if (c.index === 0) {
    return `${c.layer.kind}:${c.layer.name}` === ownKey ? { kind: "agent-layer", layer: c.layer.name } : { kind: "launcher-layer", layer: c.layer.name }
  }
  return { kind: "extended-layer", layer: c.layer.name, layerKind: c.layer.kind === "group" ? "group" : "agent" }
}

function answerOfRule(c: Candidate, chain: Layer[], mode: Mode, ownKey?: string): Answer {
  const id = `${c.layer.name}:${c.rule.pattern.text}`
  const reason: PolicyReason = c.layer.kind === "agent" ? "agent-rule" : "shared-rule"
  const origin = originOfRule(c, ownKey)
  if (mode.explicit) {
    // An unsealed rule never picks who answers: the owner does, with the default exception.
    return {
      verdict: c.rule.decision, ruleId: id, reason, origin, step: 3, unsealed: true,
      responders: letsThrough(c.rule.decision) ? [] : OWNER, delegable: false,
      ...(c.rule.decision === "deny" ? { exception: OWNER } : {}),
    }
  }
  const responders = letsThrough(c.rule.decision) ? [] : (c.rule.approver ?? inherited(chain, c.index, "approver") ?? OWNER)
  const exception = c.rule.decision !== "deny"
    ? undefined
    : (c.rule.exception ?? inherited(chain, c.index, "exception") ?? inherited(chain, c.index, "approver") ?? OWNER)
  return {
    verdict: c.rule.decision, ruleId: id, reason, origin, step: 3, delegable: true, responders,
    ...(exception !== undefined ? { exception } : {}),
    ...(c.rule.timeoutMs !== undefined ? { timeoutMs: c.rule.timeoutMs } : {}),
  }
}

function declaredVerdict(d: DeclaredDefault, mutates: boolean | undefined, deps: PolicyInput["deps"]): Verdict {
  if (d === "auto") return "allow"
  if (d === "always") return "ask"
  if (d === "on-mutate") return mutates === false ? "allow" : "ask"
  if (typeof d === "string" && d.startsWith("policy:")) return deps?.policyVerdict?.(d.slice("policy:".length)) ?? "ask"
  return "ask"
}

const truthOf = (rule: Rule, mode: Mode): Truth => (rule.when === undefined || rule === mode.assume ? "true" : evaluateCondition(rule.when, mode.facts))

/** The rule may apply now: not rejected, its condition holds. */
const live = (rule: Rule, mode: Mode): boolean => rule.rejected === undefined && truthOf(rule, mode) === "true"

/** Under one pattern, the rules whose condition holds pass before the rule without one. */
function conditionalFirst(rules: Rule[]): Rule[] {
  const held = new Set(rules.filter(r => r.when !== undefined).map(r => r.pattern.text))
  return rules.filter(r => r.when !== undefined || !held.has(r.pattern.text))
}

/** The rule step 3 retains: the first layer of the chain with a match, for the first lookup key. */
function ruleOfChain(chain: Layer[], subject: PolicySubjectInput, input: PolicyCall["input"], match: string | undefined, mode: Mode, ownLayer: Layer | undefined, ignored: string[]): Candidate | undefined {
  if (isUnnameable(subject.target)) return undefined
  for (const key of lookupKeys(subject)) {
    const ps = patternSubject(key, subject, input, match)
    for (let i = 0; i < chain.length; i += 1) {
      const matching = chain[i]!.rules.filter(r => live(r, mode) && ruleMatches(r, ps, mode))
      const kept = chain[i] === ownLayer ? matching.filter(r => !barred(r.decision, mode)) : matching
      if (kept.length < matching.length) for (const r of matching) if (barred(r.decision, mode)) ignored.push(`${chain[i]!.name}:${r.pattern.text}`)
      const found = conditionalFirst(kept).map(rule => ({ rule, layer: chain[i]!, index: i }))
      if (found.length > 0) return best(found, ps.uncertain !== undefined)
    }
  }
  return undefined
}

/**
 * The rules that match the call but cannot be applied as written: rejected, or an `ask` / `deny` whose
 * condition is unknown. An `allow` or `notify` of unknown condition does not apply and is not listed.
 */
function doubtfulRules(layers: Array<{ layer: Layer; index: number }>, subject: PolicySubjectInput, input: PolicyCall["input"], match: string | undefined, mode: Mode): Candidate[] {
  if (isUnnameable(subject.target)) return []
  const out = new Map<Rule, Candidate>()
  for (const key of lookupKeys(subject)) {
    const ps = patternSubject(key, subject, input, match)
    for (const { layer, index } of layers) {
      for (const rule of layer.rules) {
        // A rejected rule counts whatever its pattern, the lone `*` of an unsealed copy included.
        const matches = rule.rejected !== undefined
          ? ruleMatches(rule, ps, { ...mode, explicit: false })
          : !letsThrough(rule.decision) && truthOf(rule, mode) === "unknown" && ruleMatches(rule, ps, mode)
        if (matches) out.set(rule, { rule, layer, index })
      }
    }
  }
  return [...out.values()]
}

/** What a doubtful rule asks at least (AIP-7, "Resolution with conditions" and "A rule that cannot be read"). */
function floorOf(c: Candidate, chain: Layer[], mode: Mode, ownKey?: string): Answer {
  const written = answerOfRule(c, chain, mode, ownKey)
  const { exception: _exception, timeoutMs: _timeout, ...rest } = written
  const owner: Answer = { ...rest, verdict: "ask", responders: OWNER, delegable: false, floor: true }
  // The exception as written, on the rule or its layer: the answer of an unsealed rule does not carry it.
  const none = (c.rule.exception ?? inherited(chain, c.index, "exception")) === "none"
  if (c.rule.rejected !== undefined) {
    if (c.rule.decision !== "deny") return owner
    return { ...rest, verdict: "deny", responders: OWNER, delegable: false, exception: none ? "none" : OWNER, floor: true }
  }
  // An unknown `ask` keeps its own responders; an unknown `deny` asks the owner alone, unless its exception is `none`.
  if (c.rule.decision !== "deny") return { ...written, floor: true }
  return none ? { ...written, exception: "none", floor: true } : owner
}

/** The stricter of the result without the doubtful rules and what one of them asks. */
function raise(base: Answer | undefined, floor: Answer): Answer {
  if (base === undefined || rankOf(floor) > rankOf(base)) return floor
  if (rankOf(floor) < rankOf(base)) return base
  if (floor.verdict === "deny") return floor.exception === "none" && base.exception !== "none" ? floor : base
  // The rule names the answer when nothing written did, or when it restricts who answers.
  const named = (base.reason === "agent-rule" || base.reason === "shared-rule") && floor.delegable
  const { implied: _implied, timeoutMs, ...kept } = named ? base : floor
  if (JSON.stringify(base.responders) === JSON.stringify(floor.responders)) {
    return { ...kept, ...(timeoutMs !== undefined ? { timeoutMs } : {}), delegable: base.delegable && floor.delegable, floor: true }
  }
  return { ...kept, responders: OWNER, delegable: false, floor: true }
}

/** Steps 3 to 5 for an identified agent whose chain is `chain`. */
function stepsThreeToFive(chain: Layer[], subject: PolicySubjectInput, input: PolicyCall["input"], match: string | undefined, mode: Mode, deps: PolicyInput["deps"], ownKey?: string, unproved = false): Answer | undefined {
  // An agent whose operator was not proved: the `allow` (or `notify`) it wrote for itself (its own layer, first of the chain) is read as not written.
  const ownLayer = unproved && ownKey !== undefined && chain[0] !== undefined && `${chain[0].kind}:${chain[0].name}` === ownKey ? chain[0] : undefined
  const ignored: string[] = []
  const withIgnored = (a: Answer): Answer => (ignored.length === 0 ? a : { ...a, ignoredOwnAllow: [...new Set(ignored)] })
  const found = ruleOfChain(chain, subject, input, match, mode, ownLayer, ignored)
  let answer = found !== undefined ? withIgnored(answerOfRule(found, chain, mode, ownKey)) : defaultAnswer()
  for (const c of doubtfulRules(chain.map((layer, index) => ({ layer, index })), subject, input, match, mode)) {
    // A rule of unknown condition counts only when it would decide had the condition held.
    if (c.rule.rejected === undefined && ruleOfChain(chain, subject, input, match, { ...mode, assume: c.rule }, ownLayer, [])?.rule !== c.rule) continue
    answer = raise(answer, withIgnored(floorOf(c, chain, mode, ownKey)))
  }
  return answer

  /** Steps 4 and 5. */
  function defaultAnswer(): Answer | undefined {
    if (mode.explicit) return undefined
    const approver = inherited(chain, 0, "approver") ?? OWNER
    if (subject.declaredDefault !== undefined) {
      const verdict = declaredVerdict(subject.declaredDefault, subject.mutates, deps)
      return withIgnored({ verdict, reason: "declared-default", origin: { kind: "declared-default" }, step: 4, delegable: true, responders: letsThrough(verdict) ? [] : approver,
        ...(verdict === "deny" ? { exception: inherited(chain, 0, "exception") ?? approver } : {}) })
    }
    // A `"*": allow` written in the agent's own layer is one of the `allow` an unproved agent does not get.
    const starLayer = chain.find(l => l.star !== undefined && !(l === ownLayer && barred(l.star, mode)))
    if (ownLayer?.star !== undefined && barred(ownLayer.star, mode) && starLayer !== ownLayer) ignored.push(`${ownLayer.name}:*`)
    const star = starLayer?.star ?? "ask"
    // A written `"*"` has an id of its own (`<layer>:*`), so an exception granted under it is not read as one for another rule-less answer.
    return withIgnored({ verdict: star, reason: "no-rule", ...(starLayer ? { ruleId: `${starLayer.name}:*` } : {}), origin: { kind: "star", ...(starLayer ? { layer: starLayer.name } : {}) }, step: 5, delegable: true, ...(starLayer === undefined ? { implied: true as const } : {}), responders: letsThrough(star) ? [] : approver,
      ...(star === "deny" ? { exception: inherited(chain, 0, "exception") ?? approver } : {}) })
  }
}

/** Step 2: the agent cannot be named. */
function unidentifiedAnswer(rules: ParsedRules, subject: PolicySubjectInput, input: PolicyCall["input"], match: string | undefined, mode: Mode, deps: PolicyInput["deps"]): Answer | undefined {
  const all: Candidate[] = []
  const layers = [...rules.layers.values()]
  if (!isUnnameable(subject.target)) {
    for (const key of lookupKeys(subject)) {
      const ps = patternSubject(key, subject, input, match)
      for (const layer of layers) {
        for (const rule of layer.rules) if (live(rule, mode) && ruleMatches(rule, ps, mode)) all.push({ rule, layer, index: 0 })
      }
      if (all.length > 0) break
    }
  }
  const candidates: Answer[] = []
  if (all.length > 0) {
    let strictest = 0
    for (const c of all) strictest = Math.max(strictest, RANK[c.rule.decision])
    const winner = best(all.filter(c => RANK[c.rule.decision] === strictest))
    const anyNone = all.some(c => c.rule.decision === "deny" && c.rule.exception === "none")
    // The responders are the owner's whatever the copy; only an unsealed copy is reported as unsealed.
    const { unsealed: _always, ...a } = answerOfRule(winner, [winner.layer], { ...mode, explicit: true })
    candidates.push({ ...a, ...(mode.explicit ? { unsealed: true } : {}), ...(a.verdict === "deny" ? { exception: anyNone ? ("none" as const) : OWNER } : {}) })
  }
  // For an agent nobody can name, a rule of unknown condition or a rejected one asks, or stays `deny`.
  for (const c of doubtfulRules(layers.map(layer => ({ layer, index: 0 })), subject, input, match, mode)) {
    const floor = floorOf(c, layerChain(rules, c.layer.kind === "defaults" ? undefined : `${c.layer.kind}:${c.layer.name}`), { ...mode, explicit: false })
    candidates.push({ ...floor, ...(mode.explicit ? { unsealed: true } : {}), ...(floor.verdict === "ask" ? { responders: OWNER, delegable: false } : {}) })
  }
  if (!mode.explicit) {
    const floor = stepsThreeToFive(layerChain(rules, undefined), subject, input, match, mode, deps)
    if (floor) candidates.push(floor)
  }
  if (candidates.length === 0) return undefined
  const top = candidates.reduce((a, b) => (supersedes(b, a) ? b : a))
  const { exception: _e, ...rest } = top
  return {
    ...rest, origin: { kind: "unidentified" }, delegable: false, responders: letsThrough(top.verdict) ? [] : OWNER,
    ...(top.verdict === "deny" ? { exception: top.exception === "none" ? ("none" as const) : OWNER } : {}),
  }
}

/** One copy of the rules, one subject, the agent and its launchers: the strictest link wins; on a tie the nearest, except that a written answer wins over one that is only the implied default. */
function answerForCopy(rules: ParsedRules, ids: AgentIdentity[], subject: PolicySubjectInput, input: PolicyCall["input"], match: string | undefined, mode: Mode, deps: PolicyInput["deps"]): Answer | undefined {
  let chosen: Answer | undefined
  for (let i = 0; i < ids.length; i += 1) {
    let answer: Answer | undefined
    if (ids[i]!.operator === undefined) {
      answer = unidentifiedAnswer(rules, subject, input, match, mode, deps)
    } else {
      // The layers of its own role, or its launcher's when its role has none.
      let key: string | undefined
      for (let j = i; j < ids.length && key === undefined; j += 1) {
        const k = agentLayerKey(ids[j]!.operator)
        if (k !== undefined && rules.layers.has(k)) key = k
      }
      answer = stepsThreeToFive(layerChain(rules, key), subject, input, match, mode, deps, agentLayerKey(ids[i]!.operator), ids[i]!.unproved === true)
    }
    if (answer && (chosen === undefined || supersedes(answer, chosen))) chosen = answer
  }
  return chosen
}

function untilReadable(state: RulesState): ParsedRules | undefined {
  return state.state === "ok" ? state.rules : undefined
}

/** The answer of one atomic subject. A `notify` sitting where `allow` is barred counts only when it makes the result stricter. */
function answerForSubject(
  p: PolicyInput, subject: PolicySubjectInput, match: string | undefined, doubt: boolean, ids: AgentIdentity[], facts: Facts,
): Answer | undefined {
  const answer = answerWith(p, subject, match, doubt, ids, false, facts)
  // Without a `notify` in the sealed copy both readings give the same result: an unsealed `notify` is never applied.
  if (p.rules.sealed.state !== "ok" || !p.rules.sealed.rules.notify) return answer
  return stricterUnderDoubt(answer, answerWith(p, subject, match, doubt, ids, true, facts))
}

/** One reading of the rules for one subject: the copies combined, the doubt guard applied. */
function answerWith(
  p: PolicyInput, subject: PolicySubjectInput, match: string | undefined, doubt: boolean, ids: AgentIdentity[], barredNotify: boolean, facts: Facts,
): Answer | undefined {
  const sealed = p.rules.sealed
  const unsealed = p.rules.unsealed
  const run = (ignoreGlob: boolean, ignoreField = false): Answer | undefined => {
    let base: Answer | undefined
    if (sealed.state === "unreadable") {
      base = { verdict: "ask", reason: "unknown", origin: { kind: "unreadable" }, step: 3, delegable: false, responders: OWNER }
    } else if (sealed.state === "ok") {
      base = answerForCopy(sealed.rules, ids, subject, p.call.input, match, { explicit: false, ignoreGlob, ignoreField, barredNotify, facts }, p.deps)
    } else if (unsealed.state === "unreadable") {
      // No seal and a block nobody can read: the spec says ask the owner.
      return { verdict: "ask", reason: "unknown", origin: { kind: "unreadable" }, step: 3, delegable: false, responders: OWNER }
    }
    const loose = untilReadable(unsealed)
    const over = loose ? answerForCopy(loose, ids, subject, p.call.input, match, { explicit: true, ignoreGlob, ignoreField, barredNotify, facts }, p.deps) : undefined
    if (over !== undefined && !letsThrough(over.verdict) && (base === undefined || supersedes(over, base))) return over
    return base
  }
  const answer = run(false)
  // A call whose input cannot be read: a rule on a field of it may apply. It is read as doubtful, the field taken as met, and a `deny` found that
  // way is only a question (the call is not refused for an address nobody knows); like the guard below it never makes the result looser.
  const unknownInput = (kept: Answer | undefined): Answer | undefined => {
    if (p.call.inputUnknown !== true) return kept
    const found = run(false, true)
    if (found === undefined) return kept
    const read: Answer = found.verdict !== "deny" ? found : (({ exception: _e, timeoutMs: _t, ...rest }) => ({ ...rest, verdict: "ask" as const, responders: OWNER, delegable: false }))(found)
    // The implied `ask` of "no rule names the call" gives way to a written rule that may apply.
    if (kept?.implied === true && found.implied !== true && !letsThrough(read.verdict)) return read
    return stricterUnderDoubt(kept, read)
  }
  if (!doubt) return unknownInput(answer)
  // A text pattern never makes the result looser than it would be without it. The guard only replaces a
  // looser answer by a stricter one; it never drops a strict one, and it also runs when the glob answer
  // was discarded (an unsealed `allow`), since a stricter rule can win once the globs are ignored.
  return unknownInput(stricterUnderDoubt(answer, run(true)))
}

/** The strictest answer of several, ties merged as AIP-7 §Several subjects asks. */
function combine(answers: Answer[]): Answer {
  let top = 0
  for (const a of answers) top = Math.max(top, rankOf(a))
  const tied = answers.filter(a => rankOf(a) === top)
  // A written answer speaks for the tie before an implied one.
  const first = tied.find(a => a.implied !== true) ?? tied[0]!
  // Nobody answers a call that goes through: ties between responders do not apply.
  if (letsThrough(first.verdict)) return first
  const same = tied.every(a => JSON.stringify([a.responders, a.timeoutMs, a.exception]) === JSON.stringify([first.responders, first.timeoutMs, first.exception]))
  if (same) return tied.some(a => a.floor === true && !a.delegable) ? { ...first, delegable: false } : first
  const anyNone = tied.some(a => a.exception === "none")
  const { timeoutMs: _dropped, exception: _unused, ...rest } = first
  return {
    ...rest, responders: OWNER, delegable: false,
    ...(first.verdict === "deny" ? { exception: anyNone ? ("none" as const) : OWNER } : {}),
  }
}

function copyOf(a: Answer, sealedState: RulesState["state"]): OriginCopy {
  if (a.unsealed === true) return "unsealed"
  if (a.origin.kind === "unreadable") return sealedState === "unreadable" ? "sealed" : "unsealed"
  return "sealed"
}

function unknownSpaceOf(call: PolicyCall): boolean {
  return [call.target, ...(call.subjects ?? []).map(s => s.target)].some(isUnknownSpace)
}

export function resolvePolicy(p: PolicyInput): PolicyResolution {
  const ids = [p.agent, ...(p.launchers ?? [])]
  const identified = p.agent.operator !== undefined
  const reports = p.rules.reports ?? []
  const base = { ruleIds: [] as string[], identified, doubt: false, reports }
  const refused = (refusal: "unknown_space" | "explicit_denial"): PolicyResolution => ({
    ...base, verdict: "deny", source: "refusal", final: true, refusal, reason: "unknown", origin: { kind: "refusal", copy: "none" }, origins: [{ kind: "refusal", copy: "none" }], step: 1, responders: OWNER, delegable: false,
  })

  // Step 1: a refusal the host already holds, or a target of a space this reader does not know.
  const all: PolicySubjectInput[] = [p.call, ...(p.call.subjects ?? [])]
  if (all.some(s => s.explicitDenial !== undefined)) return refused("explicit_denial")
  if (unknownSpaceOf(p.call)) return refused("unknown_space")

  // The subjects: the target first (a compound command split in place), then the others once each.
  const seen = new Set<string>([p.call.target])
  const subjects: Array<{ subject: PolicySubjectInput; match: string | undefined; doubt: boolean; facts: Facts }> = []
  const facts = p.facts ?? {}
  const blind = withoutCheckoutFacts(facts)
  const readings: Array<{ subject: PolicySubjectInput; text: string; doubtful: boolean; via: string; facts: Facts; uncertain?: { raw: string; words: string; nameHidden: boolean } }> = []
  for (const s of all) {
    if (s !== p.call) {
      if (seen.has(s.target)) continue
      seen.add(s.target)
    }
    if (s.shell === true && s.matchString !== undefined) {
      let concurrent = false
      const split = splitCompound(s.matchString, () => { concurrent = true })
      // A part may run after, or beside, one that changes the checkout.
      // In a compound command a push is never proved harmless, the first part included.
      const { "git.push_protected": pushProtected, ...others } = facts
      const leading = split.parts.length > 1 && pushProtected === false ? others : facts
      split.parts.forEach((part, i) => subjects.push({ subject: s, match: part, doubt: split.doubt, facts: i > 0 || concurrent || split.doubt ? blind : leading }))
      // Another reading keeps the facts only when it is a part as written, spaces aside: a wrapper or a
      // program named another way can change what the facts describe.
      const first = subjects.at(-split.parts.length)!
      for (const r of commandReadings(s.matchString, split.parts)) {
        const same = split.parts.length === 1 && r.text.trim() === split.parts[0]!.replace(/\s+2>&1$/, "")
        readings.push({ subject: s, ...r, facts: same ? first.facts : blind })
      }
    } else {
      subjects.push({ subject: s, match: s.matchString, doubt: false, facts })
    }
  }

  const answers: Answer[] = []
  let doubt = false
  for (const s of subjects) {
    doubt = doubt || s.doubt
    const a = answerForSubject(p, s.subject, s.match, s.doubt, ids, s.facts)
    if (a) answers.push(a)
  }
  // The other readings of a command: only a written `deny`, `ask` or `notify` counts, and a doubtful reading asks a person, it never refuses.
  for (const r of readings) {
    const a = answerForSubject(p, r.uncertain !== undefined ? { ...r.subject, uncertain: r.uncertain } : r.subject, r.text, false, ids, r.facts)
    if (a === undefined || a.verdict === "allow" || (a.reason !== "agent-rule" && a.reason !== "shared-rule")) continue
    const reading = { text: r.text, doubtful: r.doubtful, via: r.via }
    if (r.doubtful && a.verdict === "deny") {
      const { exception: _exception, ...asked } = a
      answers.push({ ...asked, verdict: "ask", responders: OWNER, delegable: false, reading })
    } else answers.push({ ...a, reading })
  }
  const sealedState = p.rules.sealed.state
  if (answers.length === 0) {
    return { ...base, verdict: undefined, source: "current-path", final: false, reason: "unknown", origin: { kind: "none", copy: "none" }, origins: [{ kind: "none", copy: "none" }], step: undefined, responders: [], delegable: true, doubt }
  }
  const chosen = combine(answers)
  const retained = (chosen.verdict === "allow" ? answers : answers.filter(a => rankOf(a) === rankOf(chosen))).slice().sort((a, b) => Number(a.implied === true) - Number(b.implied === true))
  const ruleIds = [...new Set(retained.flatMap(a => (a.ruleId !== undefined ? [a.ruleId] : [])))]
  const ignoredOwnAllow = [...new Set(answers.flatMap(a => a.ignoredOwnAllow ?? []))]
  // Independent of the order of the subjects: sealed when any retained answer is sealed (the sealed rules
  // alone give this verdict), unsealed-stricter only when every retained answer is an unsealed rule.
  const entries: OriginEntry[] = retained.map(a => ({ ...a.origin, copy: copyOf(a, sealedState) }))
  const anySealed = entries.some(e => e.copy === "sealed")
  const source: PolicyResolution["source"] = anySealed
    ? (sealedState === "ok" ? "sealed" : "unreadable")
    : entries[0]!.kind === "unreadable" ? "unreadable" : "unsealed-stricter"
  return {
    ...base, verdict: chosen.verdict, source, final: false,
    origin: entries[0]!, origins: entries,
    ...(ruleIds[0] !== undefined ? { rule: ruleIds[0] } : {}), ruleIds, reason: chosen.reason, step: chosen.step,
    responders: chosen.responders, delegable: chosen.delegable, doubt,
    ...(retained.every(a => a.implied === true) ? { impliedDefault: true as const } : {}),
    ...(ignoredOwnAllow.length > 0 ? { ignoredOwnAllow } : {}),
    // The rule played on another reading of the command, and on no other: the explanation says which one.
    ...(chosen.reading !== undefined ? { reading: chosen.reading } : {}),
    ...(chosen.exception !== undefined ? { exception: chosen.exception } : {}),
    ...(chosen.timeoutMs !== undefined ? { timeoutMs: chosen.timeoutMs } : {}),
  }
}
