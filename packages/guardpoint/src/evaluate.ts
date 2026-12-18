/**
 * Evaluate a loaded rules pack against a projection: compute the signals,
 * collect them into the evidence the rules judge reads, walk the AIP-65
 * ladder (structural, semantic, optional model rung), then apply the deciding
 * rule's mode, the seam capabilities, the rewrite ceiling and the excerpt.
 */

import { createHash } from "node:crypto"
import {
  evaluateWhen,
  runDecision,
  type AbstainReason,
  type Decision,
  type DecisionSpec,
  type DecisionWhen,
  type Judge,
  type Rung,
  type RunDecisionDeps,
} from "@agentproto/decision"
import { compilePack, type CompiledPack, type CompiledRule } from "./compile.js"
import {
  allowedDisposition,
  type AbstainPolicy,
  type Disposition,
  type SeamCapabilities,
} from "./dispositions.js"
import type { LoadedRule, RulesPack } from "./pack.js"
import type { RewriteLedger } from "./rewrite-ledger.js"
import {
  computeSignals,
  fold,
  project,
  splitSentences,
  type Projection,
  type SignalValue,
} from "./signals.js"

export interface GuardVerdict {
  disposition: Disposition
  ruleId?: string
  ruleVersion?: string
  correction?: string
  excerpt?: string
  /** A rule in shadow mode: measured, never applied. */
  observed?: { ruleId: string; would: Disposition }
  abstained?: { reason: AbstainReason; policy: AbstainPolicy }
  degraded?: { from: Disposition; to: Disposition }
  decision: Decision
}

export interface EvaluateInput {
  seam: SeamCapabilities
  pack: RulesPack
  compiled?: CompiledPack
  projection: Projection
  turnId?: string
  ledger?: RewriteLedger
  deps?: Partial<RunDecisionDeps>
}

const ABSTAIN_TRACE_REASONS: readonly AbstainReason[] = [
  "configuration-error",
  "unavailable",
  "circuit-open",
  "budget-exhausted",
]

const POLICY_RANK: Record<AbstainPolicy, number> = {
  "pass-counted": 0,
  escalate: 1,
  hold: 2,
}

const LETTER = /\p{L}/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isTrueSignal(value: SignalValue | undefined): boolean {
  if (value === true) return true
  return typeof value === "number" && Number.isFinite(value) && value !== 0
}

function collectFields(when: DecisionWhen, out: Set<string>): void {
  if ("allOf" in when) {
    for (const child of when.allOf) collectFields(child, out)
  } else if ("anyOf" in when) {
    for (const child of when.anyOf) collectFields(child, out)
  } else if ("not" in when) {
    collectFields(when.not, out)
  } else {
    out.add(when.field)
  }
}

function setPath(root: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  if (segments.length === 0) return
  let cur = root
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!
    const next = cur[segment]
    if (isRecord(next)) {
      cur = next
    } else {
      const created: Record<string, unknown> = {}
      cur[segment] = created
      cur = created
    }
  }
  cur[segments[segments.length - 1]!] = value
}

/**
 * Build the nested evidence object for the nested `when` language. Signals
 * whose key is a prefix of another (`form.x` and `form.x.count`) cannot both
 * be a scalar in a nested tree: the deeper path wins when any active rule
 * references it, otherwise the shallower boolean is kept.
 */
function buildEvidence(
  signals: Record<string, SignalValue>,
  semanticCounts: Record<string, number>,
  truncated: boolean,
  structuralWhens: readonly DecisionWhen[],
): Record<string, unknown> {
  const referenced = new Set<string>()
  for (const when of structuralWhens) collectFields(when, referenced)

  const keys = Object.keys(signals)
  const isPrefix = (key: string): boolean => keys.some(other => other !== key && other.startsWith(`${key}.`))
  const deepReferenced = (key: string): boolean => {
    for (const field of referenced) if (field.startsWith(`${key}.`)) return true
    return false
  }
  const scalar = new Set<string>()
  for (const key of keys) {
    if (isPrefix(key) && deepReferenced(key)) continue
    scalar.add(key)
  }
  const scalarPrefixes = [...scalar].filter(isPrefix)
  const underScalarPrefix = (key: string): boolean =>
    scalarPrefixes.some(prefix => key.startsWith(`${prefix}.`))

  const evidence: Record<string, unknown> = {}
  for (const key of keys) {
    if (!scalar.has(key) || underScalarPrefix(key)) continue
    setPath(evidence, key.split("."), signals[key])
  }
  for (const [key, value] of Object.entries(signals)) {
    if (!(key in evidence)) evidence[key] = value
  }

  const signalObject: Record<string, unknown> = isRecord(evidence.signals)
    ? { ...evidence.signals }
    : {}
  for (const [id, count] of Object.entries(semanticCounts)) signalObject[id] = count
  evidence.signals = signalObject

  const projectionObject: Record<string, unknown> = isRecord(evidence.projection)
    ? { ...evidence.projection }
    : {}
  projectionObject.truncated = truncated
  evidence.projection = projectionObject

  return evidence
}

function firesMin(rule: CompiledRule): number | undefined {
  return rule.firesMin
}

function mostConservativePolicy(rules: readonly CompiledRule[]): AbstainPolicy {
  let policy: AbstainPolicy = "pass-counted"
  for (const rule of rules) {
    if (POLICY_RANK[rule.onAbstain] > POLICY_RANK[policy]) policy = rule.onAbstain
  }
  return policy
}

function withTraceDetail(decision: Decision, detail: string): Decision {
  return {
    ...decision,
    rungs: [
      ...decision.rungs,
      {
        rung: "capabilities",
        judge: "guardpoint",
        mode: "decide",
        projection: "full",
        status: "skipped",
        detail,
      },
    ],
  }
}

/** All patterns in the pack: the pack format does not bind a pattern file to
 *  a specific rule, so the deciding rule sees the pack's patterns. */
function patternsForRule(pack: RulesPack): string[] {
  const patterns: string[] = []
  for (const file of pack.patterns) {
    for (const rawLine of file.patterns) {
      const line = rawLine.trim()
      if (line === "" || line.startsWith("#")) continue
      const folded = fold(line)
      if (folded !== "") patterns.push(folded)
    }
  }
  return patterns
}

function containsPattern(sentence: string, pattern: string): boolean {
  if (pattern === "") return false
  let from = 0
  while (from <= sentence.length - pattern.length) {
    const index = sentence.indexOf(pattern, from)
    if (index === -1) return false
    const before = index === 0 ? "" : ([...sentence.slice(0, index)].at(-1) ?? "")
    const afterIndex = index + pattern.length
    const after =
      afterIndex >= sentence.length ? "" : ([...sentence.slice(afterIndex)][0] ?? "")
    if ((before === "" || !LETTER.test(before)) && (after === "" || !LETTER.test(after))) {
      return true
    }
    from = index + 1
  }
  return false
}

function findExcerpt(projected: Projection, patterns: readonly string[]): string | undefined {
  if (patterns.length === 0) return undefined
  const sentences = projected.sentences ?? splitSentences(projected.text)
  for (const sentence of sentences) {
    const folded = fold(sentence)
    if (folded === "") continue
    if (patterns.some(pattern => containsPattern(folded, pattern))) {
      return sentence.length > 280 ? sentence.slice(0, 280) : sentence
    }
  }
  return undefined
}

export async function evaluate(input: EvaluateInput): Promise<GuardVerdict> {
  const { seam, pack, projection } = input
  const deps = input.deps
  const compiled = input.compiled ?? compilePack(pack, pack.manifest.digest ?? "")
  const packRuleById = new Map(pack.rules.map(rule => [rule.id, rule]))
  const projected = project(projection)

  const signals = computeSignals(pack, projection)
  const semanticCounts: Record<string, number> = {}
  for (const rule of compiled.rules) {
    if (rule.family !== "semantic") continue
    const def = packRuleById.get(rule.id)
    if (def?.fires === undefined) continue
    let count = 0
    for (const name of def.fires.signals) {
      if (isTrueSignal(signals[name])) count++
    }
    semanticCounts[rule.id] = count
  }

  const structuralActive = compiled.rules.filter(
    rule => rule.family === "structural" && packRuleById.get(rule.id)?.when !== undefined,
  )
  const semanticActive = compiled.rules.filter(
    rule => rule.family === "semantic" && packRuleById.get(rule.id)?.fires !== undefined,
  )
  const structuralWhens = structuralActive
    .map(rule => packRuleById.get(rule.id)?.when)
    .filter((when): when is DecisionWhen => when !== undefined)

  const evidence = buildEvidence(
    signals,
    semanticCounts,
    projected.truncated === true,
    structuralWhens,
  )

  const modelJudge = deps?.resolveJudge?.("model")
  const rungs: Rung[] = [
    { name: "structural", judge: "structural", timeoutMs: 0 },
    { name: "semantic", judge: "semantic", timeoutMs: 0 },
  ]
  if (modelJudge !== undefined) {
    rungs.push({
      name: "model",
      judge: "model",
      timeoutMs: seam.budgetMs,
      maxExposure: "third-party",
    })
  }
  const spec: DecisionSpec = { ...compiled.spec, rungs }
  const resolveJudge = (judge: string): Judge | undefined => {
    if (judge === "structural") return compiled.structural
    if (judge === "semantic") return compiled.semantic
    if (judge === "model") return modelJudge
    return deps?.resolveJudge?.(judge)
  }
  const runDeps: RunDecisionDeps = {
    resolveJudge,
    ...(deps?.now !== undefined ? { now: deps.now } : {}),
    ...(deps?.signal !== undefined ? { signal: deps.signal } : {}),
    ...(deps?.circuits !== undefined ? { circuits: deps.circuits } : {}),
  }

  let decision = await runDecision(spec, evidence, runDeps)

  let disposition: Disposition = "pass"
  let ruleId: string | undefined
  let ruleVersion: string | undefined
  let correction: string | undefined
  let observed: GuardVerdict["observed"]
  let abstained: GuardVerdict["abstained"]
  let degraded: GuardVerdict["degraded"]
  let decidingRule: CompiledRule | undefined

  const applyMode = (rule: CompiledRule, wanted: Disposition): Disposition => {
    if (rule.mode === "shadow") {
      observed = { ruleId: rule.id, would: wanted }
      return "pass"
    }
    if (rule.mode === "warn") return "annotate"
    return wanted
  }

  if (decision.status === "decided" && decision.decidedBy === "structural") {
    const matched = structuralActive.find(rule => {
      const when = packRuleById.get(rule.id)?.when
      return when !== undefined && evaluateWhen(when, evidence)
    })
    if (matched !== undefined) {
      const def: LoadedRule | undefined = packRuleById.get(matched.id)
      const outcome = def?.outcome ?? "fault"
      const wanted: Disposition =
        outcome === "ok" ? "pass" : (matched.dispositions[0] ?? "block")
      ruleId = matched.id
      ruleVersion = matched.version
      if (wanted !== "pass" && matched.correction !== undefined) correction = matched.correction
      decidingRule = matched
      disposition = applyMode(matched, wanted)
    } else {
      disposition = decision.result?.value === "ok" ? "pass" : "block"
    }
  } else if (decision.status === "decided" && decision.decidedBy === "semantic") {
    const matched = semanticActive.find(rule => {
      const min = firesMin(rule)
      return min !== undefined && (semanticCounts[rule.id] ?? 0) >= min
    })
    if (matched !== undefined) {
      const wanted: Disposition = "rewrite"
      ruleId = matched.id
      ruleVersion = matched.version
      if (matched.correction !== undefined) correction = matched.correction
      decidingRule = matched
      disposition = applyMode(matched, wanted)
    } else {
      disposition = "rewrite"
    }
  } else if (decision.status === "decided" && decision.decidedBy === "model") {
    disposition = decision.result?.value === "ok" ? "pass" : "block"
  } else {
    const partial = semanticActive.find(rule => {
      const min = firesMin(rule)
      const count = semanticCounts[rule.id] ?? 0
      return min !== undefined && count >= 1 && count < min
    })
    if (partial !== undefined) {
      ruleId = partial.id
      ruleVersion = partial.version
      if (partial.correction !== undefined) correction = partial.correction
      decidingRule = partial
      disposition = applyMode(partial, "annotate")
    } else {
      const trace = decision.rungs.find(
        rung =>
          rung.status === "abstained" &&
          rung.reason !== undefined &&
          ABSTAIN_TRACE_REASONS.includes(rung.reason),
      )
      if (trace !== undefined && trace.reason !== undefined) {
        const policy = mostConservativePolicy(compiled.rules)
        abstained = { reason: trace.reason, policy }
        disposition =
          policy === "hold" ? "hold" : policy === "escalate" ? "annotate" : "pass"
      } else {
        disposition = "pass"
      }
    }
  }

  const capped = allowedDisposition(disposition, seam)
  if (capped.degraded) degraded = { from: disposition, to: capped.disposition }
  disposition = capped.disposition
  if (degraded !== undefined) {
    decision = withTraceDetail(decision, `degraded ${degraded.from} -> ${degraded.to}: seam cannot carry it out`)
  }

  const textSha = createHash("sha256").update(projected.text).digest("hex").slice(0, 16)
  if (disposition === "rewrite" && input.ledger !== undefined) {
    const key = { turnId: input.turnId ?? "", textSha }
    if (input.ledger.count(key) >= 2) {
      const ceiling = allowedDisposition("hold", seam)
      if (ceiling.degraded && degraded === undefined) {
        degraded = { from: "rewrite", to: ceiling.disposition }
      }
      decision = withTraceDetail(
        decision,
        `rewrite ceiling reached for ${textSha}: rewrite -> ${ceiling.disposition}`,
      )
      disposition = ceiling.disposition
    } else {
      input.ledger.record(key)
    }
  }

  let excerpt: string | undefined
  if (decidingRule !== undefined) {
    excerpt = findExcerpt(projected, patternsForRule(pack))
  }

  return {
    disposition,
    ...(ruleId !== undefined ? { ruleId } : {}),
    ...(ruleVersion !== undefined ? { ruleVersion } : {}),
    ...(correction !== undefined ? { correction } : {}),
    ...(excerpt !== undefined ? { excerpt } : {}),
    ...(observed !== undefined ? { observed } : {}),
    ...(abstained !== undefined ? { abstained } : {}),
    ...(degraded !== undefined ? { degraded } : {}),
    decision,
  }
}
