import { describe, expect, it } from "vitest"
import { createCircuitBreaker } from "../health.js"
import type { Judge, JudgeAnswer } from "../judge.js"
import { runDecision, type DecisionSpec } from "../ladder.js"

const unavailable = (): JudgeAnswer => ({ status: "abstained", reason: "unavailable", latencyMs: 1 })
const answered = (probabilities: Record<string, number> = { a: 0, b: 1 }): JudgeAnswer => ({
  status: "answered",
  probabilities,
  calibration: "native",
  latencyMs: 1,
})
const judge = (id: string, fn: () => JudgeAnswer | Promise<JudgeAnswer>): Judge => ({
  id,
  kind: "typed",
  forms: ["choice", "ordinal"],
  exposure: "local",
  answer: async () => fn(),
})

const choiceSpec = (rungs: DecisionSpec["rungs"], extra: Partial<DecisionSpec> = {}): DecisionSpec => ({
  id: "t",
  version: "1",
  question: { form: "choice", instructions: "pick", options: { a: "A", b: "B" } },
  rungs,
  minConfidence: 0.8,
  fallback: "a",
  ...extra,
})

describe("runDecision health and budget", () => {
  it("an open circuit abstains circuit-open and the judge is not called", async () => {
    const breaker = createCircuitBreaker()
    for (let i = 0; i < 3; i++) breaker.record("j", unavailable())
    let calls = 0
    const j = judge("j", () => {
      calls++
      return answered()
    })
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j, circuits: breaker })
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "circuit-open" })
    expect(calls).toBe(0)
    expect(d.decidedBy).toBe("fallback")
  })

  it("keeps the cause of an unresolved judge's open circuit in later traces", async () => {
    const circuits = createCircuitBreaker()
    const spec = choiceSpec([{ name: "r1", judge: "missing" }])
    const deps = { resolveJudge: () => undefined, circuits }
    const first = await runDecision(spec, {}, deps)
    const second = await runDecision(spec, {}, deps)
    expect(first.rungs[0]).toMatchObject({ reason: "configuration-error" })
    expect(second.rungs[0]).toMatchObject({ reason: "circuit-open", circuitCause: "configuration-error" })
  })

  it("a rung whose timeout would exceed maxLatencyMs is not called, nor are later rungs that exceed it", async () => {
    let calls = 0
    const j = judge("j", () => {
      calls++
      return answered()
    })
    const spec = choiceSpec(
      [
        { name: "r1", judge: "j", timeoutMs: 1500 },
        { name: "r2", judge: "j", timeoutMs: 1500 },
      ],
      { budget: { maxLatencyMs: 1000 } },
    )
    const d = await runDecision(spec, {}, { resolveJudge: () => j })
    expect(d.rungs.map(r => ({ status: r.status, reason: r.reason }))).toEqual([
      { status: "abstained", reason: "budget-exhausted" },
      { status: "abstained", reason: "budget-exhausted" },
    ])
    expect(calls).toBe(0)
  })

  it("the latency budget counts elapsed time since the decision started", async () => {
    let t = 0
    const calls: string[] = []
    const j1 = judge("j1", () => {
      calls.push("j1")
      t = 700
      return answered({ a: 0.4, b: 0.6 })
    })
    const j2 = judge("j2", () => {
      calls.push("j2")
      return answered()
    })
    const spec = choiceSpec(
      [
        { name: "r1", judge: "j1", timeoutMs: 400 },
        { name: "r2", judge: "j2", timeoutMs: 400 },
        { name: "r3", judge: "j2", timeoutMs: 400 },
      ],
      { budget: { maxLatencyMs: 1000 } },
    )
    const d = await runDecision(spec, {}, { resolveJudge: id => (id === "j1" ? j1 : j2), now: () => t })
    expect(d.rungs.map(r => r.reason ?? r.status)).toEqual(["below-threshold", "budget-exhausted", "budget-exhausted"])
    expect(calls).toEqual(["j1"])
  })

  it("records a judge answer in the circuit breaker", async () => {
    const breaker = createCircuitBreaker()
    const j = judge("j", () => unavailable())
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j, circuits: breaker })
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "unavailable" })
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 1 })
  })

  it("a skipped rung does not consume the probe after the cooldown", async () => {
    let t = 1000
    const breaker = createCircuitBreaker({ now: () => t })
    for (let i = 0; i < 3; i++) breaker.record("j", unavailable())
    t += 60_000
    let calls = 0
    const j = judge("j", () => {
      calls++
      return answered()
    })
    const skipped = await runDecision(
      choiceSpec([{ name: "verify", judge: "j", mode: "verify" }]),
      {},
      { resolveJudge: () => j, circuits: breaker, now: () => t },
    )
    expect(skipped.rungs[0]).toMatchObject({ status: "skipped" })
    expect(calls).toBe(0)
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j, circuits: breaker, now: () => t })
    expect(d.rungs[0]).toMatchObject({ status: "answered" })
    expect(calls).toBe(1)
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 0 })
  })

  it("an outer abort does not count as judge unavailability", async () => {
    const breaker = createCircuitBreaker()
    breaker.record("j", unavailable())
    breaker.record("j", unavailable())
    const j: Judge = {
      id: "j",
      kind: "typed",
      forms: ["choice"],
      exposure: "local",
      answer: () => new Promise(() => {}),
    }
    const ctl = new AbortController()
    const p = runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j, circuits: breaker, signal: ctl.signal })
    ctl.abort()
    const d = await p
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "unavailable" })
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 2 })
  })

  it("does not record invalid output in the breaker", async () => {
    const breaker = createCircuitBreaker()
    breaker.record("j", unavailable())
    const j = judge("j", () => answered({ a: 0.5, zzz: 0.5 }))
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j, circuits: breaker })
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "invalid-output" })
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 1 })
  })

  it("does not record a self-reported answer rejected by the rung", async () => {
    const breaker = createCircuitBreaker()
    const j = judge("j", () => ({ ...answered(), calibration: "self-reported" }))
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j, circuits: breaker })
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "self-reported" })
    expect(breaker.state("j")).toEqual({ open: false, consecutiveUnavailable: 0 })
  })

  it("includes budget in the spec digest", async () => {
    const j = judge("j", () => answered())
    const base = choiceSpec([{ name: "r1", judge: "j", timeoutMs: 100 }])
    const a = await runDecision({ ...base, budget: { maxLatencyMs: 1000 } }, {}, { resolveJudge: () => j })
    const b = await runDecision({ ...base, budget: { maxLatencyMs: 2000 } }, {}, { resolveJudge: () => j })
    expect(a.spec.digest).not.toBe(b.spec.digest)
  })
})
