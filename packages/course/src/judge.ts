import type { Control } from "./schema.js"
import { pickHint } from "./hints.js"

/** The only data a judge ever receives (rubric, criteria, the learner's input, an optional expected text). */
export interface JudgeRequest {
  rubric: string
  criteria: { id: string; text: string }[]
  expected?: string
  input: string
  locale: string
  timeout_ms: number
}
export interface JudgeResult {
  verdict: "valid" | "not_yet" | "unsure"
  /** Exact excerpt of `input`. */
  citation?: string
  criteria?: { id: string; met: boolean | null }[]
  model?: string
  latency_ms?: number
}
/** Injected by the host application. This package ships no implementation. */
export interface Judge {
  judge(req: JudgeRequest, signal?: AbortSignal): Promise<JudgeResult>
}

export const DEFAULT_JUDGE_TIMEOUT_MS = 8000

const squash = (s: string) => s.replace(/\s+/g, " ").trim()

/** True when `citation` is a substring of `input`, whitespace-normalised. */
export function citationInInput(citation: string | undefined, input: string): boolean {
  if (citation === undefined || squash(citation) === "") return false
  return squash(input).includes(squash(citation))
}

export type JudgeOutcome = {
  verdict: "passed" | "not_yet" | "declared"
  reason: "ok" | "unsure" | "judge_unavailable"
  hint?: string
  signal?: "unsure" | "judge_unavailable"
}

/**
 * Maps a judge answer to a verdict. A refusal always returns the author's hint, never the judge's text;
 * an error, a timeout, a missing judge or a citation that is not in the input gives `declared`.
 */
export function resolveJudgeResult(
  control: Extract<Control, { type: "judge" }>,
  input: string,
  outcome: { result: JudgeResult } | { error: unknown } | null,
  attempts: number,
): JudgeOutcome {
  if (outcome === null || "error" in outcome) return { verdict: "declared", reason: "judge_unavailable", signal: "judge_unavailable" }
  const r = outcome.result
  if (r.verdict === "unsure") return { verdict: "declared", reason: "unsure", signal: "unsure" }
  if (!citationInInput(r.citation, input)) return { verdict: "declared", reason: "unsure", signal: "unsure" }
  if (r.verdict === "valid") return { verdict: "passed", reason: "ok" }
  const unmet = r.criteria?.find((c) => c.met === false)
  const authored = unmet ? control.criteria.find((c) => c.id === unmet.id)?.hint : undefined
  return { verdict: "not_yet", reason: "ok", hint: authored ?? pickHint(control.hints, attempts) }
}
