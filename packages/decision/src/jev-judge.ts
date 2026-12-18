/**
 * A Jev (TypeSafe System One) judge: `typed`, calibration `native`. One POST
 * per answer, no retry loop (the ladder escalates instead, and a retry would
 * eat the rung deadline); the caller's abort signal is passed to `fetch`.
 * Key resolution stays with the host: pass `apiKey` already resolved.
 * Never throws: every failure is an abstention.
 */

import type { Judge, JudgeAnswer, JudgeContext, Question } from "./judge.js"
import { optionKeys } from "./judge.js"

export const JEV_DEFAULT_URL = "https://api.typesafe.ai/v1/systemone"
export const JEV_DEFAULT_MODEL = "jev-latest"
const QUESTION_KEY = "decision"

export interface JevJudgeOptions {
  readonly baseUrl?: string
  readonly apiKey: string
  readonly fetch?: typeof globalThis.fetch
  readonly model?: string
  readonly id?: string
}

const abstain = (reason: "unavailable" | "invalid-output" | "configuration-error", detail: string, started: number): JudgeAnswer => ({
  status: "abstained",
  reason,
  detail,
  latencyMs: Date.now() - started,
})

export function createJevJudge(opts: JevJudgeOptions): Judge {
  return {
    id: opts.id ?? "jev",
    kind: "typed",
    forms: ["choice", "ordinal"],
    exposure: "third-party",
    async answer(q: Question, input: unknown, ctx: JudgeContext): Promise<JudgeAnswer> {
      const started = Date.now()
      if (!opts.apiKey.trim()) return abstain("configuration-error", "judge credentials are missing", started)
      const criteria =
        q.form === "choice" ? q.options : Object.fromEntries(q.levels.map(l => [l.key, l.criteria]))
      const keys = optionKeys(q)
      const fetchImpl = opts.fetch ?? globalThis.fetch
      let res: Response
      try {
        res = await fetchImpl((opts.baseUrl ?? JEV_DEFAULT_URL).replace(/\/+$/, ""), {
          method: "POST",
          headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: opts.model ?? JEV_DEFAULT_MODEL,
            state: input,
            questions: { [QUESTION_KEY]: { type: "choice", instructions: q.instructions, criteria } },
          }),
          signal: ctx.signal,
        })
      } catch (e) {
        return abstain("unavailable", `request failed: ${e instanceof Error ? e.message : String(e)}`, started)
      }
      if (!res.ok) return abstain("unavailable", `HTTP ${res.status}`, started)
      let raw: unknown
      try {
        raw = await res.json()
      } catch {
        return abstain("invalid-output", "response body was not JSON", started)
      }
      const answers = (raw as { answers?: Record<string, unknown> } | null)?.answers
      const a = answers?.[QUESTION_KEY] as { type?: unknown; choice?: unknown; confidence?: unknown; probabilities?: unknown } | undefined
      if (!a || a.type !== "choice" || typeof a.choice !== "string" || !keys.includes(a.choice)) {
        return abstain("invalid-output", "no valid choice answer", started)
      }
      const rawProbs = a.probabilities && typeof a.probabilities === "object" ? (a.probabilities as Record<string, unknown>) : {}
      const probabilities: Record<string, number> = {}
      for (const k of keys) {
        const v = rawProbs[k]
        probabilities[k] = typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0
      }
      const sum = Object.values(probabilities).reduce((s, v) => s + v, 0)
      if (sum <= 0) return abstain("invalid-output", "no usable probabilities", started)
      // Jev may leave mass on options the question does not list: renormalise
      // over the question's options (the spec's own rule for native logprobs).
      for (const k of keys) probabilities[k] = probabilities[k]! / sum
      return {
        status: "answered",
        probabilities,
        calibration: "native",
        ...(typeof a.confidence === "number" ? { judgeConfidence: a.confidence } : {}),
        latencyMs: Date.now() - started,
      }
    },
  }
}
