/**
 * The AIP-65 ladder (first step): `runDecision(spec, input, deps)` walks an
 * ordered list of rungs, each a judge that answers or abstains, under a
 * per-rung deadline, and returns a `Decision` with a trace of every rung.
 *
 * Deadline: each rung runs under `AbortSignal.any([outer, rung timer])`. The
 * rung timer is a plain `setTimeout` + `AbortController` (not
 * `AbortSignal.timeout`) so fake timers drive it in tests and it is cleared as
 * soon as the rung settles. A judge that does not answer by the deadline, or
 * answers after it, is recorded as `unavailable` and the ladder moves on. A
 * judge that throws is an abstention too.
 *
 * Supported so far: `choice` and `ordinal` questions, rung modes `decide`
 * and `bound`, the floor (`set` / `min`), `fallback`, exposure limits,
 * calibration (`self-reported` abstains unless allowed), sampled records,
 * circuit breakers and the latency budget.
 * Not yet: `verify` rungs (traced as skipped), the `probability` form
 * (see `pickProbability`), cost budgets, projections, human rungs.
 *
 * Browser-safe: no `node:` import.
 */

import { digestOf, fnv1aHasher, type Hasher } from "./digest.js"
import type { CircuitBreaker, CircuitCause } from "./health.js"
import { optionKeys } from "./judge.js"
import type {
  AbstainReason,
  Calibration,
  Cost,
  Exposure,
  Judge,
  JudgeKind,
  Probabilities,
  Question,
  RuleMatch,
  RulesPackIdentity,
} from "./judge.js"
import { pickChoice, pickOrdinal, validateDistribution } from "./pick.js"
import { recordDecision, type DecisionSink } from "./record.js"
import { evaluateWhen, type DecisionWhen } from "./when.js"

export interface Rung {
  readonly name: string
  /** A key given to `resolveJudge`. */
  readonly judge: string
  readonly mode?: "decide" | "bound" | "verify"
  readonly minConfidence?: number
  readonly maxExposure?: Exposure
  /** Default 30000. `Infinity` means no deadline (the legacy `decide()` path). */
  readonly timeoutMs?: number
  readonly allowSelfReported?: boolean
  readonly escalateOnDoubt?: boolean
}

export interface FloorRule {
  readonly when: DecisionWhen
  /** Fixes the answer; no rung runs. */
  readonly set?: string
  /** Ordinal only: no answer below this level. */
  readonly min?: string
}

export interface DecisionSpec {
  readonly id: string
  readonly version: string
  readonly question: Question
  readonly rungs: readonly Rung[]
  readonly floor?: readonly FloorRule[]
  /** Default confidence a decide rung needs. Default 0.8. */
  readonly minConfidence?: number
  /** Ordinal pick rule. Default "conservative". */
  readonly pick?: "conservative" | "argmax"
  /** Choice/ordinal answer when no rung decides. Absent on a choice: undecided. */
  readonly fallback?: string
  /** `sample`: rate in [0,1] of routine decisions recorded. Default 1. */
  readonly record?: { readonly sample?: number }
  /** Optional decision budget. Only `maxLatencyMs` is enforced for now. */
  readonly budget?: { readonly maxLatencyMs?: number }
}

export interface ChoiceResult {
  readonly form: "choice" | "ordinal"
  readonly value: string
  readonly probabilities: Probabilities
}

export interface RungTrace {
  readonly rung: string
  readonly judge: string
  readonly kind?: JudgeKind
  readonly mode: "decide" | "bound" | "verify"
  readonly exposure?: Exposure
  readonly projection: "full"
  readonly status: "answered" | "abstained" | "skipped"
  readonly reason?: AbstainReason
  readonly circuitCause?: CircuitCause
  readonly rule?: RuleMatch
  readonly detail?: string
  /** The rung's own pick, also kept when below threshold. */
  readonly result?: ChoiceResult
  readonly confidence?: number
  readonly judgeConfidence?: number
  readonly calibration?: Calibration
  readonly latencyMs?: number
  readonly cost?: Cost
}

export interface Decision {
  readonly decisionId: string
  readonly spec: { readonly id: string; readonly version: string; readonly digest: string }
  readonly inputDigest: string
  readonly rulesPacks?: readonly RulesPackIdentity[]
  readonly status: "decided" | "undecided"
  readonly result?: ChoiceResult
  readonly confidence?: number
  /** "floor" | "fallback" | a rung name. */
  readonly decidedBy?: string
  readonly lowerBound?: string
  readonly floorApplied: boolean
  readonly rungs: readonly RungTrace[]
  readonly createdAt: string
}

export interface RunDecisionDeps {
  readonly resolveJudge: (judge: string) => Judge | undefined
  readonly now?: () => number
  /** Outer abort: cancels the current rung and every later one. */
  readonly signal?: AbortSignal
  readonly sink?: DecisionSink
  readonly hasher?: Hasher
  readonly random?: () => number
  readonly newId?: () => string
  /** Optional per-judge circuit breaker; open circuits abstain without a call. */
  readonly circuits?: CircuitBreaker
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MIN_CONFIDENCE = 0.8
const EXPOSURE_RANK: Record<Exposure, number> = { local: 0, "first-party": 1, "third-party": 2 }

const ABORTED = Symbol("aborted")

function oneHot(keys: readonly string[], value: string): Probabilities {
  return Object.fromEntries(keys.map(k => [k, k === value ? 1 : 0]))
}

/** randomUUID throws outside secure browser contexts (plain http): fall back. */
function defaultId(): string {
  try {
    return globalThis.crypto.randomUUID()
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
}

export async function runDecision(spec: DecisionSpec, input: unknown, deps: RunDecisionDeps): Promise<Decision> {
  const now = deps.now ?? Date.now
  const decisionStarted = now()
  const hasher = deps.hasher ?? fnv1aHasher
  const q = spec.question
  const keys = optionKeys(q)
  const ordinal = q.form === "ordinal"
  const decisionId = deps.newId?.() ?? `${spec.id}:${defaultId()}`
  const evidence: Record<string, unknown> =
    input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
  const idx = (k: string): number => keys.indexOf(k)
  const traces: RungTrace[] = []
  const rulesPacks = new Map<string, RulesPackIdentity>()
  let floorApplied = false
  let lowerBound: string | undefined

  const finish = (
    status: Decision["status"],
    extra: { result?: ChoiceResult; confidence?: number; decidedBy?: string },
  ): Decision => {
    const decision: Decision = {
      decisionId,
      spec: {
        id: spec.id,
        version: spec.version,
        digest: digestOf(
          { id: spec.id, version: spec.version, question: spec.question, rungs: spec.rungs, floor: spec.floor, fallback: spec.fallback, minConfidence: spec.minConfidence, pick: spec.pick, budget: spec.budget },
          hasher,
        ),
      },
      inputDigest: digestOf(input, hasher),
      status,
      ...extra,
      ...(lowerBound !== undefined ? { lowerBound } : {}),
      floorApplied,
      rungs: traces,
      ...(rulesPacks.size > 0 ? { rulesPacks: [...rulesPacks.values()] } : {}),
      createdAt: new Date(now()).toISOString(),
    }
    if (deps.sink) {
      void recordDecision(decision, {
        ...(spec.record?.sample !== undefined ? { sample: spec.record.sample } : {}),
        ...(deps.random ? { random: deps.random } : {}),
        sink: deps.sink,
      })
    }
    return decision
  }

  const skipRest = (from: number): void => {
    for (let i = from; i < spec.rungs.length; i++) {
      const rung = spec.rungs[i]!
      const judge = deps.resolveJudge(rung.judge)
      traces.push({
        rung: rung.name,
        judge: rung.judge,
        ...(judge ? { kind: judge.kind, exposure: judge.exposure } : {}),
        mode: rung.mode ?? "decide",
        projection: "full",
        status: "skipped",
      })
    }
  }

  // ── floor ───────────────────────────────────────────────────────────────
  for (const rule of spec.floor ?? []) {
    if (!evaluateWhen(rule.when, evidence)) continue
    if (rule.set !== undefined && idx(rule.set) >= 0) {
      floorApplied = true
      skipRest(0)
      return finish("decided", {
        result: { form: q.form, value: rule.set, probabilities: oneHot(keys, rule.set) },
        confidence: 1,
        decidedBy: "floor",
      })
    }
    if (ordinal && rule.min !== undefined && idx(rule.min) >= 0) {
      floorApplied = true
      if (lowerBound === undefined || idx(rule.min) > idx(lowerBound)) lowerBound = rule.min
    }
  }
  const top = keys[keys.length - 1]!
  if (ordinal && lowerBound === top) {
    // Nothing can be heavier: no model call can change the answer.
    skipRest(0)
    return finish("decided", {
      result: { form: "ordinal", value: top, probabilities: oneHot(keys, top) },
      confidence: 1,
      decidedBy: "floor",
    })
  }

  const raise = (value: string): string => (lowerBound !== undefined && idx(lowerBound) > idx(value) ? lowerBound : value)
  const cumulativeTo = (probs: Probabilities, value: string): number => {
    let c = 0
    for (let i = 0; i <= idx(value); i++) c += probs[keys[i]!] ?? 0
    return Math.min(1, c)
  }
  const conservativePicks: string[] = []

  // ── rungs ───────────────────────────────────────────────────────────────
  for (let i = 0; i < spec.rungs.length; i++) {
    const rung = spec.rungs[i]!
    const mode = rung.mode ?? "decide"
    const base = { rung: rung.name, judge: rung.judge, mode, projection: "full" as const }
    const abstain = (reason: AbstainReason, extra: Partial<RungTrace> = {}): void => {
      traces.push({ ...base, status: "abstained", reason, ...extra })
    }

    if (mode === "verify" || (mode === "bound" && !ordinal)) {
      traces.push({ ...base, status: "skipped", detail: mode === "verify" ? "verify rungs are not implemented yet" : "bound is ordinal only" })
      continue
    }
    const timeoutMs = rung.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const judge = deps.resolveJudge(rung.judge)
    if (!judge) {
      const reason = "configuration-error"
      if (deps.circuits?.cause?.(rung.judge) === reason) {
        abstain("circuit-open", { circuitCause: reason })
      } else {
        deps.circuits?.record(rung.judge, { status: "abstained", reason, latencyMs: 0 })
        abstain(reason, { detail: "judge could not be resolved" })
      }
      continue
    }
    const meta = { judge: judge.id, kind: judge.kind, exposure: judge.exposure }
    const judgeId = judge.id
    if (!judge.forms.includes(q.form)) {
      abstain("unsupported-form", meta)
      continue
    }
    if (EXPOSURE_RANK[judge.exposure] > EXPOSURE_RANK[rung.maxExposure ?? "local"]) {
      abstain("policy-denied", meta)
      continue
    }
    if (deps.signal?.aborted) {
      abstain("unavailable", { ...meta, detail: "aborted" })
      continue
    }
    if (
      spec.budget?.maxLatencyMs !== undefined &&
      now() - decisionStarted + timeoutMs > spec.budget.maxLatencyMs
    ) {
      abstain("budget-exhausted", meta)
      continue
    }
    // Gate right before the call so a granted probe is never leaked by an
    // earlier skip/deny path.
    if (deps.circuits?.gate(judgeId) === "open") {
      const circuitCause = deps.circuits.cause?.(judgeId)
      abstain("circuit-open", { ...meta, ...(circuitCause !== undefined ? { circuitCause } : {}) })
      continue
    }

    // Call the judge under the rung deadline.
    const started = now()
    const ctx = (signal: AbortSignal) => ({ decisionId, rung: rung.name, deadlineAt: started + timeoutMs, signal })
    let answer: Awaited<ReturnType<Judge["answer"]>> | typeof ABORTED
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (judge.answerSync) {
        answer = judge.answerSync(q, input, ctx(deps.signal ?? new AbortController().signal))
      } else {
        const ctl = new AbortController()
        if (Number.isFinite(timeoutMs)) timer = setTimeout(() => ctl.abort(new Error("rung deadline")), timeoutMs)
        const signal = deps.signal ? AbortSignal.any([deps.signal, ctl.signal]) : ctl.signal
        const gone = new Promise<typeof ABORTED>(res => {
          if (signal.aborted) res(ABORTED)
          else signal.addEventListener("abort", () => res(ABORTED), { once: true })
        })
        answer = await Promise.race([judge.answer(q, input, ctx(signal)), gone])
        if (answer !== ABORTED && signal.aborted) answer = ABORTED // answered after the deadline
      }
    } catch (e) {
      const latencyMs = now() - started
      if (!deps.signal?.aborted) {
        // The breaker counts `unavailable` answers only (AIP-65 section 7).
        deps.circuits?.record(judgeId, { status: "abstained", reason: "unavailable", latencyMs })
      }
      abstain("unavailable", { ...meta, detail: e instanceof Error ? e.message : String(e), latencyMs })
      continue
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    const latencyMs = now() - started
    if (answer === ABORTED) {
      if (!deps.signal?.aborted) {
        // The breaker counts `unavailable` answers only (AIP-65 section 7).
        deps.circuits?.record(judgeId, { status: "abstained", reason: "unavailable", latencyMs })
      }
      abstain("unavailable", { ...meta, detail: deps.signal?.aborted ? "aborted" : "rung deadline exceeded", latencyMs })
      continue
    }
    if (answer.status === "abstained") {
      if (answer.reason !== "invalid-output") {
        // The breaker counts `unavailable` answers only (AIP-65 section 7).
        deps.circuits?.record(judgeId, answer)
      }
      abstain(answer.reason, { ...meta, ...(answer.detail !== undefined ? { detail: answer.detail } : {}), latencyMs, ...(answer.cost ? { cost: answer.cost } : {}) })
      continue
    }

    const invalid = validateDistribution(keys, answer.probabilities)
    if (invalid) {
      abstain("invalid-output", { ...meta, detail: invalid, latencyMs })
      continue
    }
    const minConfidence = rung.minConfidence ?? spec.minConfidence ?? DEFAULT_MIN_CONFIDENCE
    const picked = ordinal
      ? pickOrdinal(keys, answer.probabilities, minConfidence, spec.pick ?? "conservative")
      : pickChoice(keys, answer.probabilities)
    const value = ordinal ? raise(picked.value) : picked.value
    const confidence = ordinal && value !== picked.value ? cumulativeTo(answer.probabilities, value) : picked.confidence
    const result: ChoiceResult = { form: q.form, value, probabilities: answer.probabilities }
    if (answer.rulesPack !== undefined && answer.rule !== undefined) {
      const pack = answer.rulesPack
      rulesPacks.set(JSON.stringify([pack.id, pack.version, pack.digest]), pack)
    }
    const answeredTrace = {
      ...base,
      ...meta,
      result,
      confidence,
      calibration: answer.calibration,
      ...(answer.rule !== undefined ? { rule: answer.rule } : {}),
      latencyMs,
      ...(answer.judgeConfidence !== undefined ? { judgeConfidence: answer.judgeConfidence } : {}),
      ...(answer.cost ? { cost: answer.cost } : {}),
      ...(answer.detail !== undefined ? { detail: answer.detail } : {}),
    }
    if (answer.calibration === "self-reported" && !rung.allowSelfReported) {
      traces.push({ ...answeredTrace, status: "abstained", reason: "self-reported" })
      continue
    }
    // The breaker counts `unavailable` answers only (AIP-65 section 7).
    deps.circuits?.record(judgeId, answer)
    if (ordinal) conservativePicks.push(value)

    if (mode === "bound") {
      lowerBound = value
      traces.push({ ...answeredTrace, status: "answered" })
      continue
    }
    const doubt =
      ordinal && rung.escalateOnDoubt === true && pickOrdinal(keys, answer.probabilities, minConfidence, "argmax").value !== picked.value
    if (confidence >= minConfidence && !doubt) {
      traces.push({ ...answeredTrace, status: "answered" })
      skipRest(i + 1)
      return finish("decided", { result, confidence, decidedBy: rung.name })
    }
    traces.push({ ...answeredTrace, status: "abstained", reason: "below-threshold" })
  }

  // ── fallback ────────────────────────────────────────────────────────────
  let fallback = spec.fallback !== undefined && idx(spec.fallback) >= 0 ? spec.fallback : undefined
  if (ordinal) {
    const candidates = [fallback, lowerBound, ...conservativePicks].filter((v): v is string => v !== undefined)
    if (candidates.length > 0) fallback = candidates.reduce((a, b) => (idx(b) > idx(a) ? b : a))
  }
  if (fallback === undefined) return finish("undecided", {})
  return finish("decided", {
    result: { form: q.form, value: fallback, probabilities: oneHot(keys, fallback) },
    decidedBy: "fallback",
  })
}
