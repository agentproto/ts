import { describe, expect, it } from "vitest"
import { control, ctx } from "./helpers.js"
import { evaluateControl, evaluateControls, parseNumber, controlUi } from "../controls.js"
import { CourseError } from "../errors.js"
import type { Judge } from "../judge.js"

const reject = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as CourseError | null

describe("choice and cards", () => {
  const choice = control({ type: "choice", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }], correct: ["a", "c"], multiple: true, hints: ["h1", "h2"] })
  it("compares sets and rejects unknown ids", async () => {
    expect((await evaluateControl(choice, { selected: ["c", "a"] }, ctx())).verdict).toBe("passed")
    expect(await evaluateControl(choice, { selected: ["a"] }, ctx({ attempts: 5 }))).toMatchObject({ verdict: "not_yet", hint: "h2" })
    expect((await reject(evaluateControl(choice, { selected: ["zzz"] }, ctx())))?.code).toBe("invalid_input")
  })

  const cards = (reveal: string) =>
    control({
      type: "cards", reveal_wrong: reveal,
      items: [{ id: "x", label: "X" }, { id: "y", label: "Y" }], buckets: [{ id: "p", label: "P" }, { id: "q", label: "Q" }],
      expected: { x: "p", y: "q" }, item_hints: { x: "look at X" }, hints: ["h"],
    })
  it("reveals only what reveal_wrong allows", async () => {
    const wrong = { placement: { x: "q", y: "p" } }
    expect((await evaluateControl(cards("none"), wrong, ctx())).reveal).toBeUndefined()
    expect((await evaluateControl(cards("count"), wrong, ctx())).reveal).toEqual({ wrong_count: 2 })
    expect((await evaluateControl(cards("items"), wrong, ctx())).reveal).toEqual({ wrong_items: ["x", "y"], item_hints: { x: "look at X" } })
    expect((await evaluateControl(cards("count"), { placement: { x: "p", y: "q" } }, ctx())).verdict).toBe("passed")
  })
  it("needs a complete placement", async () => {
    expect((await reject(evaluateControl(cards("count"), { placement: { x: "p" } }, ctx())))?.code).toBe("invalid_input")
    expect((await reject(evaluateControl(cards("count"), { placement: { x: "p", y: "zz" } }, ctx())))?.code).toBe("invalid_input")
  })
})

describe("number", () => {
  it("parses decimals with a comma or a point and thin spaces", () => {
    expect(parseNumber("12,5")).toBe(12.5)
    expect(parseNumber(" 1 234,5 ")).toBe(1234.5)
    expect(() => parseNumber("1,234.5")).toThrow(CourseError)
    expect(() => parseNumber("abc")).toThrow(CourseError)
  })
  it("applies absolute and relative tolerance", async () => {
    const abs = control({ type: "number", expected: 100, tolerance: 0.5, hints: ["h"] })
    const rel = control({ type: "number", expected: 100, tolerance: 0.1, tolerance_mode: "rel", hints: ["h"] })
    expect((await evaluateControl(abs, { value: "100,4" }, ctx())).verdict).toBe("passed")
    expect((await evaluateControl(abs, { value: 101 }, ctx())).verdict).toBe("not_yet")
    expect((await evaluateControl(rel, { value: 109 }, ctx())).verdict).toBe("passed")
    expect((await evaluateControl(rel, { value: 111 }, ctx())).verdict).toBe("not_yet")
  })
  it("reads a reference value on the server side", async () => {
    const c = control({ type: "number", expected: { file: "exemple/a.json", pointer: "/v" }, hints: ["h"] })
    expect((await evaluateControl(c, { value: 7 }, ctx({ resolveRef: () => 7 }))).verdict).toBe("passed")
  })
})

describe("prediction", () => {
  const c = control({
    type: "prediction", items: [{ id: "t", label: "T", kind: "direction", options: ["up", "down"] }],
    observed: { expected: 10, tolerance: 0 }, expected_prediction: { t: "up" }, reveal: "run it", hints: ["h"],
  })
  it("freezes first, then compares observed (T9)", async () => {
    expect((await reject(evaluateControl(c, { observed: 10 }, ctx())))?.code).toBe("prediction_not_frozen")
    const frozen = await evaluateControl(c, { prediction: { t: "down" } }, ctx())
    expect(frozen).toMatchObject({ verdict: "not_yet", reason: "frozen", countsAttempt: false, frozen: { t: "down" } })
    expect((await reject(evaluateControl(c, { prediction: { t: "up" } }, ctx({ frozen: { t: "down" } }))))?.code).toBe("prediction_frozen")
    const seen = await evaluateControl(c, { observed: 10 }, ctx({ frozen: { t: "down" } }))
    // A wrong prediction never blocks; it is reported.
    expect(seen).toMatchObject({ verdict: "passed", prediction_match: false })
    expect((await evaluateControl(c, { observed: 11 }, ctx({ frozen: { t: "up" } }))).verdict).toBe("not_yet")
  })
  it("without observed, freezing passes", async () => {
    const d = control({ type: "prediction", items: [{ id: "n", label: "N", kind: "number" }], hints: ["h"] })
    expect((await evaluateControl(d, { prediction: { n: "3,5" } }, ctx()))).toMatchObject({ verdict: "passed", frozen: { n: 3.5 } })
  })
})

describe("judge glue (no judge implementation ships)", () => {
  const c = control({
    type: "judge", input: "w", rubric: "SECRET RUBRIC", hints: ["author hint"],
    criteria: [{ id: "k", text: "SECRET CRITERION", hint: "criterion hint" }],
  })
  const text = "I split the rent equally between us"
  const run = (judge?: Judge) => evaluateControl(c, {}, ctx({ judge, writtenText: () => text }))
  it("a failing judge or a missing judge gives declared (T10)", async () => {
    expect(await run({ judge: async () => { throw new Error("boom") } })).toMatchObject({ verdict: "declared", reason: "judge_unavailable", signal: "judge_unavailable" })
    expect(await run()).toMatchObject({ verdict: "declared", reason: "judge_unavailable" })
  })
  it("a citation outside the input gives declared (T10)", async () => {
    expect(await run({ judge: async () => ({ verdict: "valid", citation: "not in the text" }) })).toMatchObject({ verdict: "declared", reason: "unsure", signal: "unsure" })
    expect(await run({ judge: async () => ({ verdict: "valid" }) })).toMatchObject({ verdict: "declared", reason: "unsure" })
  })
  it("maps valid, not_yet (author hint only) and unsure", async () => {
    expect((await run({ judge: async () => ({ verdict: "valid", citation: "split  the rent" }) })).verdict).toBe("passed")
    const no = await run({ judge: async () => ({ verdict: "not_yet", citation: "the rent", criteria: [{ id: "k", met: false }] }) })
    expect(no).toMatchObject({ verdict: "not_yet", hint: "criterion hint" })
    const plain = await run({ judge: async () => ({ verdict: "not_yet", citation: "the rent" }) })
    expect(plain.hint).toBe("author hint")
    expect((await run({ judge: async () => ({ verdict: "unsure" }) })).verdict).toBe("declared")
  })
  it("only sends the rubric, criteria and the learner's text", async () => {
    let seen: unknown
    await run({ judge: async (req) => ((seen = req), { verdict: "unsure" }) } as never)
    seen = undefined
    await evaluateControl(c, {}, ctx({ writtenText: () => text, judge: { judge: async (req) => ((seen = req), { verdict: "unsure" }) } }))
    expect(Object.keys(seen as object).sort()).toEqual(["criteria", "input", "locale", "rubric", "timeout_ms"])
    expect((seen as { input: string }).input).toBe(text)
  })
})

describe("several controls", () => {
  const list = [
    control({ id: "n", type: "number", expected: 1, hints: ["first"] }),
    control({ id: "m", type: "number", expected: 2, hints: ["second"] }),
    control({ id: "opt", type: "declare", label: "x", blocking: false }),
  ]
  it("not_yet carries the first refused control's hint; passes when all blocking pass", async () => {
    const bad = await evaluateControls(list, { n: { value: 9 }, m: { value: 9 } }, ctx())
    expect(bad).toMatchObject({ verdict: "not_yet", hint: "first" })
    const good = await evaluateControls(list, { n: { value: 1 }, m: { value: 2 } }, ctx())
    expect(good.verdict).toBe("passed")
    expect(good.controls.map((c) => c.id)).toEqual(["n", "m"])
  })
  it("declared only when a blocking control is declared", async () => {
    const withDecl = [list[0]!, control({ id: "d", type: "declare", label: "x" })]
    expect((await evaluateControls(withDecl, { n: { value: 1 }, d: { declared: true } }, ctx())).verdict).toBe("declared")
    expect((await reject(evaluateControls(list, { n: { value: 1 } }, ctx())))?.code).toBe("invalid_input")
  })
  it("human is declared with a pending signal", async () => {
    const r = await evaluateControl(control({ type: "human", label: "ok?" }), {}, ctx())
    expect(r).toMatchObject({ verdict: "declared", reason: "human_pending", signal: "human_pending" })
  })
})

describe("controlUi", () => {
  it("never carries an expected value", () => {
    const ui = JSON.stringify(
      [
        control({ type: "choice", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], correct: ["a"], hints: ["secret hint"] }),
        control({ type: "number", expected: 99, hints: ["h"], unit: "EUR" }),
        control({ type: "judge", input: "w", rubric: "RUBRIC", criteria: [{ id: "k", text: "CRIT" }], hints: ["h"] }),
      ].map(controlUi),
    )
    for (const secret of ["correct", "expected", "RUBRIC", "CRIT", "secret hint", "99"]) expect(ui).not.toContain(secret)
  })
})
