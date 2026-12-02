import { describe, expect, it } from "vitest"
import { createRulesJudge } from "../rules-judge.js"
import type { ChoiceQuestion } from "../judge.js"

const q: ChoiceQuestion = { form: "choice", instructions: "pick", options: { a: "A", b: "B", c: "C" } }
const ctx = { decisionId: "d", rung: "rules", deadlineAt: Date.now() + 1000, signal: new AbortController().signal }

describe("rules judge", () => {
  const judge = createRulesJudge({
    id: "rules",
    rules: [
      { id: "r1", when: { field: "enemy.dx", lte: 47 }, choose: "b" },
      { id: "r2", when: { field: "hp", lt: 3 }, probabilities: { a: 0.25, b: 0.25, c: 0.5 } },
    ],
  })
  it("answers synchronously with exact calibration", () => {
    const a = judge.answerSync(q, { enemy: { dx: 10 } }, ctx)
    expect(a).toMatchObject({ status: "answered", calibration: "exact", probabilities: { a: 0, b: 1, c: 0 } })
  })
  it("first matching rule wins and a declared distribution is kept", () => {
    const a = judge.answerSync(q, { hp: 1 }, ctx)
    expect(a).toMatchObject({ status: "answered", probabilities: { c: 0.5 } })
  })
  it("abstains no-match, never throws", () => {
    expect(judge.answerSync(q, {}, ctx)).toMatchObject({ status: "abstained", reason: "no-match" })
    expect(judge.answerSync(q, null, ctx)).toMatchObject({ status: "abstained", reason: "no-match" })
  })
  it("a rule choosing an option outside the question abstains invalid-output", () => {
    const bad = createRulesJudge({ id: "bad", rules: [{ id: "x", when: { field: "k", eq: 1 }, choose: "zzz" }] })
    expect(bad.answerSync(q, { k: 1 }, ctx)).toMatchObject({ status: "abstained", reason: "invalid-output" })
  })
  it("async answer agrees with answerSync", async () => {
    expect(await judge.answer(q, { enemy: { dx: 10 } }, ctx)).toEqual(judge.answerSync(q, { enemy: { dx: 10 } }, ctx))
  })
  it("a declared distribution that does not sum to 1 abstains invalid-output, not answered", () => {
    const bad = createRulesJudge({ id: "bad", rules: [{ id: "x", when: { field: "k", eq: 1 }, probabilities: { a: 0.25, b: 0.25 } }] })
    expect(bad.answerSync(q, { k: 1 }, ctx)).toMatchObject({ status: "abstained", reason: "invalid-output" })
    const neg = createRulesJudge({ id: "neg", rules: [{ id: "x", when: { field: "k", eq: 1 }, probabilities: { a: 1.5, b: -0.5 } }] })
    expect(neg.answerSync(q, { k: 1 }, ctx)).toMatchObject({ status: "abstained", reason: "invalid-output" })
  })
})
