import { describe, expect, it } from "vitest"
import { runDecision, type DecisionSpec } from "../ladder.js"
import { createRulesJudge } from "../rules-judge.js"
import type { Judge, JudgeAnswer } from "../judge.js"
import { pickChoice, pickOrdinal } from "../pick.js"

const answered = (probabilities: Record<string, number>, calibration: "exact" | "native" | "self-reported" = "native"): JudgeAnswer => ({
  status: "answered",
  probabilities,
  calibration,
  latencyMs: 1,
})
const fake = (id: string, kind: Judge["kind"], fn: () => JudgeAnswer | Promise<JudgeAnswer>): Judge => ({
  id,
  kind,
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

describe("pick", () => {
  it("choice argmax with first-option tie-break", () => {
    expect(pickChoice(["a", "b"], { a: 0.5, b: 0.5 })).toEqual({ value: "a", confidence: 0.5 })
  })
  it("ordinal conservative: the spec example", () => {
    expect(pickOrdinal(["light", "standard", "deep"], { standard: 0.55, deep: 0.45 }, 0.8, "conservative")).toMatchObject({ value: "deep" })
    expect(pickOrdinal(["light", "standard", "deep"], { standard: 0.55, deep: 0.45 }, 0.8, "argmax")).toMatchObject({ value: "standard" })
  })
})

describe("runDecision", () => {
  it("first confident rung decides, later rungs are skipped in the trace", async () => {
    const judges: Record<string, Judge> = {
      j1: fake("j1", "typed", () => answered({ a: 0.1, b: 0.9 })),
      j2: fake("j2", "typed", () => answered({ a: 1, b: 0 })),
    }
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j1" }, { name: "r2", judge: "j2" }]), {}, { resolveJudge: id => judges[id] })
    expect(d).toMatchObject({ status: "decided", decidedBy: "r1", result: { form: "choice", value: "b" } })
    expect(d.rungs.map(r => r.status)).toEqual(["answered", "skipped"])
  })
  it("a below-threshold rung escalates to the next", async () => {
    const judges = {
      j1: fake("j1", "typed", () => answered({ a: 0.4, b: 0.6 })),
      j2: fake("j2", "typed", () => answered({ a: 0.05, b: 0.95 })),
    } as Record<string, Judge>
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j1" }, { name: "r2", judge: "j2" }]), {}, { resolveJudge: id => judges[id] })
    expect(d.decidedBy).toBe("r2")
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "below-threshold" })
  })
  it("an abstention escalates; nothing decides means fallback", async () => {
    const j = fake("j", "typed", () => ({ status: "abstained", reason: "unavailable", latencyMs: 1 }))
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j })
    expect(d).toMatchObject({ status: "decided", decidedBy: "fallback", result: { value: "a" } })
  })
  it("no fallback on a choice means undecided", async () => {
    const j = fake("j", "typed", () => ({ status: "abstained", reason: "unavailable", latencyMs: 1 }))
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }], { fallback: undefined }), {}, { resolveJudge: () => j })
    expect(d.status).toBe("undecided")
  })
  it("a judge that throws is an abstention, not a crash", async () => {
    const j = fake("j", "typed", () => {
      throw new Error("boom")
    })
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j })
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "unavailable" })
  })
  it("an unresolvable judge abstains with a configuration error", async () => {
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "nope" }]), {}, { resolveJudge: () => undefined })
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "configuration-error" })
  })
  it("probabilities over unknown keys or not summing to 1 are invalid-output", async () => {
    const j1 = fake("j", "typed", () => answered({ a: 0.5, zzz: 0.5 }))
    const j2 = fake("j", "typed", () => answered({ a: 0.5, b: 0.2 }))
    for (const j of [j1, j2]) {
      const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j })
      expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "invalid-output" })
    }
  })
  it("self-reported calibration abstains unless the rung allows it", async () => {
    const j = fake("j", "llm", () => answered({ a: 0, b: 1 }, "self-reported"))
    const denied = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j })
    expect(denied.rungs[0]).toMatchObject({ status: "abstained", reason: "self-reported" })
    const allowed = await runDecision(choiceSpec([{ name: "r1", judge: "j", allowSelfReported: true }]), {}, { resolveJudge: () => j })
    expect(allowed.decidedBy).toBe("r1")
  })
  it("exposure above the rung's maxExposure is policy-denied", async () => {
    const j: Judge = { ...fake("j", "llm", () => answered({ a: 0, b: 1 })), exposure: "third-party" }
    const d = await runDecision(choiceSpec([{ name: "r1", judge: "j" }]), {}, { resolveJudge: () => j })
    expect(d.rungs[0]).toMatchObject({ status: "abstained", reason: "policy-denied" })
  })
  it("a rule on a nested field fires through a rules rung (enemy.dx)", async () => {
    const rules = createRulesJudge({ id: "rules", rules: [{ id: "garde", when: { allOf: [{ field: "camX", gte: 1060 }, { field: "enemy.dx", lte: 47 }] }, choose: "b" }] })
    const spec = choiceSpec([{ name: "rules", judge: "rules" }])
    const hit = await runDecision(spec, { camX: 1100, enemy: { dx: 32 } }, { resolveJudge: () => rules })
    expect(hit).toMatchObject({ decidedBy: "rules", result: { value: "b" } })
    const miss = await runDecision(spec, { camX: 1100 }, { resolveJudge: () => rules })
    expect(miss.decidedBy).toBe("fallback")
  })
  it("floor set ends the decision with no rung called", async () => {
    let called = false
    const j = fake("j", "typed", () => {
      called = true
      return answered({ a: 1, b: 0 })
    })
    const spec = choiceSpec([{ name: "r1", judge: "j" }], { floor: [{ when: { field: "dead", eq: true }, set: "b" }] })
    const d = await runDecision(spec, { dead: true }, { resolveJudge: () => j })
    expect(called).toBe(false)
    expect(d).toMatchObject({ decidedBy: "floor", floorApplied: true, result: { value: "b" } })
  })
  it("ordinal: a bound rung raises later answers; floor min applies", async () => {
    const spec: DecisionSpec = {
      id: "o",
      version: "1",
      question: { form: "ordinal", instructions: "x", levels: [{ key: "light", criteria: "" }, { key: "standard", criteria: "" }, { key: "deep", criteria: "" }] },
      rungs: [{ name: "rules", judge: "rules", mode: "bound" }, { name: "m", judge: "m" }],
      minConfidence: 0.8,
      fallback: "deep",
    }
    const rules = createRulesJudge({ id: "rules", rules: [{ id: "r", when: { field: "risky", eq: true }, choose: "standard" }] })
    const m = fake("m", "typed", () => answered({ light: 0.95, standard: 0.05, deep: 0 }))
    const d = await runDecision(spec, { risky: true }, { resolveJudge: id => (id === "rules" ? rules : m) })
    expect(d).toMatchObject({ decidedBy: "m", result: { value: "standard" }, lowerBound: "standard" })
  })
})
