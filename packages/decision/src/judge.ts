/**
 * The AIP-65 Judge contract (section 2): a judge answers a typed question with
 * a distribution over the options, or abstains. A judge MUST NOT throw.
 * Browser-safe: types only.
 */

export type QuestionForm = "choice" | "ordinal" | "probability"

export interface ChoiceQuestion {
  readonly form: "choice"
  readonly instructions: string
  /** Option key -> criteria. */
  readonly options: Readonly<Record<string, string>>
}

export interface OrdinalQuestion {
  readonly form: "ordinal"
  readonly instructions: string
  /** Lowest first. */
  readonly levels: readonly { readonly key: string; readonly criteria: string }[]
}

export type Question = ChoiceQuestion | OrdinalQuestion

/** Option keys of a question, in order (levels lowest first). */
export function optionKeys(q: Question): string[] {
  return q.form === "choice" ? Object.keys(q.options) : q.levels.map(l => l.key)
}

export type JudgeKind = "rules" | "typed" | "llm" | "human"
export type Exposure = "local" | "first-party" | "third-party"
export type Calibration = "heuristic" | "exact" | "native" | "sampled" | "self-reported"
export type Probabilities = Readonly<Record<string, number>>

export interface JudgeContext {
  readonly decisionId: string
  /** The rung's name. */
  readonly rung: string
  /** Epoch ms; the judge MUST answer or abstain before it. */
  readonly deadlineAt: number
  /** Aborted at the rung deadline or by the caller. */
  readonly signal: AbortSignal
}

export interface Cost {
  readonly usd?: number
  readonly tokensIn?: number
  readonly tokensOut?: number
  readonly quotaUnits?: number
}

export type AbstainReason =
  | "below-threshold"
  | "unsupported-form"
  | "policy-denied"
  | "projection-denied"
  | "circuit-open"
  | "budget-exhausted"
  | "invalid-input"
  | "no-match"
  | "unavailable"
  | "configuration-error"
  | "invalid-output"
  | "self-reported"
  | "declined"
  | "expired"

export interface RuleMatch {
  readonly id: string
  readonly version: string
  readonly family: "structural" | "semantic"
}

export interface RulesPackIdentity {
  readonly id: string
  readonly version: string
  readonly digest: string
}

export type JudgeAnswer =
  | {
      readonly status: "answered"
      readonly probabilities: Probabilities
      readonly calibration: Calibration
      readonly rule?: RuleMatch
      readonly rulesPack?: RulesPackIdentity
      readonly judgeConfidence?: number
      readonly cost?: Cost
      readonly latencyMs: number
      /** Free-form, non-normative: which rule fired, the model name, ... */
      readonly detail?: string
    }
  | {
      readonly status: "abstained"
      readonly reason: AbstainReason
      readonly detail?: string
      readonly cost?: Cost
      readonly latencyMs: number
    }

export interface Judge {
  readonly id: string
  readonly kind: JudgeKind
  readonly forms: readonly QuestionForm[]
  readonly exposure: Exposure
  answer(q: Question, input: unknown, ctx: JudgeContext): Promise<JudgeAnswer>
  /** Present on judges that need no I/O (rules): same answer, no promise,
   *  usable on a per-frame path. */
  answerSync?(q: Question, input: unknown, ctx: JudgeContext): JudgeAnswer
}
