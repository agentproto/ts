/**
 * The `rules` judge (AIP-65 section 2): first matching rule returns a
 * distribution, calibration `exact`; no match abstains `no-match`. Synchronous
 * by design (`answerSync`) so a per-frame path pays no promise.
 */

import { evaluateWhen, type DecisionWhen } from "./when.js"
import { optionKeys } from "./judge.js"
import { validateDistribution } from "./pick.js"
import type { Judge, JudgeAnswer, JudgeContext, Probabilities, Question, RuleMatch, RulesPackIdentity } from "./judge.js"

export interface JudgeRule {
  readonly id: string
  readonly when: DecisionWhen
  readonly version?: string
  readonly family?: RuleMatch["family"]
  /** Probability 1 for this option. */
  readonly choose?: string
  /** Or a declared distribution (a signal score: not certainty). Missing options count as 0. */
  readonly probabilities?: Probabilities
}

export interface RulesJudge extends Judge {
  readonly kind: "rules"
  answerSync(q: Question, input: unknown, ctx?: JudgeContext): JudgeAnswer
}

export function createRulesJudge(opts: { readonly id: string; readonly rules: readonly JudgeRule[]; readonly pack?: RulesPackIdentity }): RulesJudge {
  const answerSync = (q: Question, input: unknown): JudgeAnswer => {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return { status: "abstained", reason: "no-match", detail: "input is not an object", latencyMs: 0 }
    }
    const keys = optionKeys(q)
    for (const rule of opts.rules) {
      if (!evaluateWhen(rule.when, input as Record<string, unknown>)) continue
      const dist: Record<string, number> = Object.fromEntries(keys.map(k => [k, 0]))
      if (rule.probabilities) {
        for (const [k, v] of Object.entries(rule.probabilities)) dist[k] = v
      } else if (rule.choose !== undefined) {
        dist[rule.choose] = 1
      } else {
        return { status: "abstained", reason: "invalid-output", detail: `rule "${rule.id}" has no outcome`, latencyMs: 0 }
      }
      for (const k of Object.keys(dist)) {
        if (!keys.includes(k)) {
          return { status: "abstained", reason: "invalid-output", detail: `rule "${rule.id}" names option "${k}" outside the question`, latencyMs: 0 }
        }
      }
      const invalid = validateDistribution(keys, dist)
      if (invalid) {
        return { status: "abstained", reason: "invalid-output", detail: `rule "${rule.id}": ${invalid}`, latencyMs: 0 }
      }
      const match = rule.version !== undefined && rule.family !== undefined
        ? { id: rule.id, version: rule.version, family: rule.family }
        : undefined
      return {
        status: "answered",
        probabilities: dist,
        calibration: rule.family === "semantic" ? "heuristic" : "exact",
        latencyMs: 0,
        detail: rule.id,
        ...(match !== undefined ? { rule: match } : {}),
        ...(opts.pack !== undefined && match !== undefined ? { rulesPack: opts.pack } : {}),
      }
    }
    return { status: "abstained", reason: "no-match", latencyMs: 0 }
  }
  return {
    id: opts.id,
    kind: "rules",
    forms: ["choice", "ordinal"],
    exposure: "local",
    answerSync,
    answer: async (q, input) => answerSync(q, input),
  }
}
