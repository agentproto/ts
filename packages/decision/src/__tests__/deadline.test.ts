import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runDecision, type DecisionSpec } from "../ladder.js"
import type { Judge } from "../judge.js"

const spec: DecisionSpec = {
  id: "t",
  version: "1",
  question: { form: "choice", instructions: "pick", options: { a: "A", b: "B" } },
  rungs: [
    { name: "slow", judge: "slow", timeoutMs: 100 },
    { name: "fast", judge: "fast", timeoutMs: 100 },
  ],
  minConfidence: 0.8,
  fallback: "a",
}
const fast: Judge = {
  id: "fast",
  kind: "typed",
  forms: ["choice"],
  exposure: "local",
  answer: async () => ({ status: "answered", probabilities: { a: 0, b: 1 }, calibration: "native", latencyMs: 1 }),
}

describe("per-rung deadline", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("a judge that never answers becomes unavailable and the ladder moves on", async () => {
    let seen: AbortSignal | undefined
    let deadlineAt = 0
    const slow: Judge = {
      id: "slow",
      kind: "typed",
      forms: ["choice"],
      exposure: "local",
      answer: (_q, _i, ctx) => {
        seen = ctx.signal
        deadlineAt = ctx.deadlineAt
        return new Promise(() => {})
      },
    }
    const p = runDecision(spec, {}, { resolveJudge: id => (id === "slow" ? slow : fast) })
    await vi.advanceTimersByTimeAsync(101)
    const d = await p
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "unavailable" })
    expect(d.decidedBy).toBe("fast")
    expect(seen?.aborted).toBe(true)
    expect(deadlineAt).toBeGreaterThan(0)
  })
  it("a judge that answers after the deadline is ignored (late = unavailable)", async () => {
    const late: Judge = {
      ...fast,
      id: "slow",
      answer: () =>
        new Promise(res =>
          setTimeout(() => res({ status: "answered", probabilities: { a: 0, b: 1 }, calibration: "native", latencyMs: 500 }), 500),
        ),
    }
    const only: DecisionSpec = { ...spec, rungs: [spec.rungs[0]!] }
    const p = runDecision(only, {}, { resolveJudge: () => late })
    await vi.advanceTimersByTimeAsync(600)
    const d = await p
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "unavailable" })
    expect(d.decidedBy).toBe("fallback")
  })
  it("the outer signal aborts the current rung too", async () => {
    const hang: Judge = { ...fast, id: "slow", answer: () => new Promise(() => {}) }
    const ctl = new AbortController()
    const only: DecisionSpec = { ...spec, rungs: [{ name: "slow", judge: "slow", timeoutMs: 60_000 }] }
    const p = runDecision(only, {}, { resolveJudge: () => hang, signal: ctl.signal })
    ctl.abort()
    const d = await p
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "unavailable" })
  })
  it("a rung's timer is cleared once it answers (no leaked timer)", async () => {
    const only: DecisionSpec = { ...spec, rungs: [{ name: "fast", judge: "fast", timeoutMs: 60_000 }] }
    await runDecision(only, {}, { resolveJudge: () => fast })
    expect(vi.getTimerCount()).toBe(0)
  })
})
