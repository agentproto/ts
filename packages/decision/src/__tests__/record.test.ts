import { describe, expect, it } from "vitest"
import { createMemorySink, recordDecision, toRecordLine } from "../record.js"
import { runDecision, type DecisionSpec } from "../ladder.js"
import { createRulesJudge } from "../rules-judge.js"
import type { Judge } from "../judge.js"
import { digestOf } from "../digest.js"

const typed = (probs: Record<string, number>): Judge => ({
  id: "t",
  kind: "typed",
  forms: ["choice"],
  exposure: "local",
  answer: async () => ({ status: "answered", probabilities: probs, calibration: "native", latencyMs: 1 }),
})
const spec = (extra: Partial<DecisionSpec> = {}): DecisionSpec => ({
  id: "t",
  version: "1",
  question: { form: "choice", instructions: "pick", options: { a: "A", b: "B" } },
  rungs: [{ name: "m", judge: "t" }],
  minConfidence: 0.8,
  fallback: "a",
  ...extra,
})

describe("records", () => {
  it("toRecordLine carries the schema tag and no input by default", async () => {
    const d = await runDecision(spec(), { secret: 1 }, { resolveJudge: () => typed({ a: 0, b: 1 }) })
    const line = toRecordLine(d, { rate: 1, why: "sampled" })
    expect(line.schema).toBe("agentproto.decision.record/v1")
    expect(JSON.stringify(line)).not.toContain("secret")
    expect(line.decision.decisionId).toBe(d.decisionId)
  })
  it("sample 0 drops a routine decision, sample 1 keeps it", async () => {
    const sink0 = createMemorySink()
    const sink1 = createMemorySink()
    const j = typed({ a: 0, b: 1 })
    await runDecision(spec({ record: { sample: 0 } }), {}, { resolveJudge: () => j, sink: sink0 })
    await runDecision(spec({ record: { sample: 1 } }), {}, { resolveJudge: () => j, sink: sink1 })
    expect(sink0.lines).toHaveLength(0)
    expect(sink1.lines).toHaveLength(1)
  })
  it("sample 0 still records fallbacks, disagreements and fired rules", async () => {
    const sink = createMemorySink()
    const rec = { record: { sample: 0 } }
    // fallback
    await runDecision(spec(rec), {}, { resolveJudge: () => typed({ a: 0.5, b: 0.5 }), sink })
    // disagreement: rules says b, model says a, both confident, verify-less => rules decides, model skipped; use bound-free two answered via first below threshold
    const rules = createRulesJudge({ id: "rules", rules: [{ id: "r", when: { field: "k", eq: 1 }, choose: "b" }] })
    await runDecision(spec({ ...rec, rungs: [{ name: "rules", judge: "rules" }] }), { k: 1 }, { resolveJudge: () => rules, sink })
    // disagreement
    const weakB = typed({ a: 0.3, b: 0.7 })
    const j2: Judge = { ...typed({ a: 1, b: 0 }), id: "t2" }
    await runDecision(
      spec({ ...rec, rungs: [{ name: "m1", judge: "t" }, { name: "m2", judge: "t2" }] }),
      {},
      { resolveJudge: id => (id === "t" ? weakB : j2), sink },
    )
    expect(sink.lines.map(l => l.sampling.why)).toEqual(["fallback", "rule-fired", "disagreement"])
  })
  it("a sampled-in line states its rate so audit math stays uniform", async () => {
    const sink = createMemorySink()
    const d = await runDecision(spec(), {}, { resolveJudge: () => typed({ a: 0, b: 1 }) })
    await recordDecision(d, { sample: 0.25, random: () => 0.1, sink })
    expect(sink.lines[0]?.sampling).toEqual({ rate: 0.25, why: "sampled" })
    await recordDecision(d, { sample: 0.25, random: () => 0.9, sink })
    expect(sink.lines).toHaveLength(1)
  })
  it("a throwing sink never breaks the decision", async () => {
    const d = await runDecision(spec(), {}, {
      resolveJudge: () => typed({ a: 0, b: 1 }),
      sink: { write: () => { throw new Error("disk full") } },
    })
    expect(d.status).toBe("decided")
  })
})

describe("digest", () => {
  it("uses the injected hasher over a stable serialisation", () => {
    const seen: string[] = []
    const h = (s: string) => {
      seen.push(s)
      return "H"
    }
    expect(digestOf({ b: 1, a: { d: 2, c: 3 } }, h)).toBe("H")
    expect(seen[0]).toBe('{"a":{"c":3,"d":2},"b":1}')
  })
})
