import { describe, expect, it } from "vitest"
import type { JurorCall, JurorPort, JurorReply } from "@agentproto/jury"
import { juryJudge, type JudgeFn } from "../index.js"

type Script = (call: JurorCall) => string

/** Fake jurors: no network, no model. A script answers each call with text. */
function fakePort(scripts: Record<string, Script>): JurorPort {
  return {
    async call(call): Promise<JurorReply> {
      const script = scripts[call.jurorId]
      return script ? { ok: true, text: script(call) } : { ok: false, class: "spawn" }
    },
  }
}

const ballot = (scores: Record<string, number>) =>
  JSON.stringify({
    scores: Object.entries(scores).map(([criterion, score]) => ({ criterion, score, reason: "because" })),
  })

/** Answers the blind round with `blind`, then keeps that score in debate. */
const stubborn =
  (blind: Record<string, number>): Script =>
  (call) =>
    call.phase === "blind"
      ? ballot(blind)
      : JSON.stringify({
          responses: [...call.prompt.matchAll(/^([a-z]+) \(/gm)].map((m) => ({
            criterion: m[1],
            action: "keep",
            score: blind[m[1] as string],
            argument: "unchanged",
          })),
        })

const jurors = [{ id: "juror-a" }, { id: "juror-b" }, { id: "juror-c" }].map((j) => ({
  ...j,
  exposure: "local" as const,
}))
const protocol = { maxRounds: 1 }

describe("juryJudge", () => {
  it("satisfies JudgeFn and maps an agreed score into [0, 1]", async () => {
    const port = fakePort({
      "juror-a": stubborn({ overall: 8 }),
      "juror-b": stubborn({ overall: 8 }),
      "juror-c": stubborn({ overall: 8 }),
    })
    const judge: JudgeFn = juryJudge({ juror: port, jurors, protocol, sensitivity: "public" })
    const verdict = await judge({ output: "an answer", criteria: "is it good?" })
    expect(verdict.value).toBeCloseTo(0.8)
    expect(verdict.passed).toBeUndefined()
    expect(verdict).toMatchObject({ agreed: true, score: 0.8 })
  })

  it("keeps the full report as metadata", async () => {
    const port = fakePort({
      "juror-a": stubborn({ overall: 6 }),
      "juror-b": stubborn({ overall: 6 }),
    })
    const verdict = await juryJudge({ juror: port, jurors: jurors.slice(0, 2), sensitivity: "public" })({
      output: { a: 1 },
      criteria: "x",
    })
    expect(verdict).toMatchObject({ agreed: true })
    const v = verdict as Awaited<ReturnType<ReturnType<typeof juryJudge>>>
    expect(v.report.status).toBe("consensus")
    expect(Object.keys(v.report.blind)).toEqual(["juror-a", "juror-b"])
  })

  it("signals no agreement explicitly, with no averaged value", async () => {
    const port = fakePort({
      "juror-a": stubborn({ overall: 2 }),
      "juror-b": stubborn({ overall: 9 }),
      "juror-c": stubborn({ overall: 9 }),
    })
    const verdict = await juryJudge({ juror: port, jurors, protocol, sensitivity: "public" })({
      output: "x",
      criteria: "y",
    })
    expect(verdict).toMatchObject({ agreed: false, score: null, value: 0, passed: false })
    expect(verdict.rationale).toMatch(/^NO AGREEMENT/)
    // the mean of 2, 9, 9 (≈ 0.67 on the scale) must not leak in as a result
    expect(verdict.value).not.toBeCloseTo(0.667, 1)
    expect(verdict.report.disagreements).toHaveLength(1)
    expect(verdict.report.reference.overall?.mean).toBeCloseTo(6.67, 1)
  })

  it("scores several criteria, and is not agreed when any one is open", async () => {
    const criteria = [
      { id: "accuracy", label: "Accuracy", scale: { min: 0, max: 4 } },
      { id: "clarity", label: "Clarity", scale: { min: 0, max: 4 } },
    ]
    const agreed = fakePort({
      "juror-a": stubborn({ accuracy: 4, clarity: 2 }),
      "juror-b": stubborn({ accuracy: 4, clarity: 2 }),
    })
    const ok = await juryJudge({ juror: agreed, jurors: jurors.slice(0, 2), criteria, sensitivity: "public" })({
      output: "x",
      criteria: "grade both",
    })
    expect(ok.outcomes).toEqual([
      { criterion: "accuracy", rawScore: 4, score: 1, agreed: true },
      { criterion: "clarity", rawScore: 2, score: 0.5, agreed: true },
    ])
    expect(ok.value).toBeCloseTo(0.75)

    const split = fakePort({
      "juror-a": stubborn({ accuracy: 4, clarity: 0 }),
      "juror-b": stubborn({ accuracy: 4, clarity: 4 }),
    })
    const open = await juryJudge({ juror: split, jurors: jurors.slice(0, 2), criteria, protocol, sensitivity: "public" })({
      output: "x",
      criteria: "grade both",
    })
    expect(open).toMatchObject({ agreed: false, score: null })
    expect(open.outcomes[0]).toMatchObject({ criterion: "accuracy", score: 1, agreed: true })
    expect(open.outcomes[1]).toMatchObject({ criterion: "clarity", score: null, agreed: false })
  })

  it("reports an incomplete jury as no agreement", async () => {
    const port = fakePort({ "juror-a": stubborn({ overall: 5 }) })
    const verdict = await juryJudge({ juror: port, jurors: jurors.slice(0, 2), sensitivity: "public" })({
      output: "x",
      criteria: "y",
    })
    expect(verdict).toMatchObject({ agreed: false, score: null })
    expect(verdict.report.status).toBe("incomplete")
  })

  it("does not call a vote or chair ruling an agreement", async () => {
    const port = fakePort({
      "juror-a": stubborn({ overall: 2 }),
      "juror-b": stubborn({ overall: 9 }),
      "juror-c": stubborn({ overall: 9 }),
    })
    const verdict = await juryJudge({
      juror: port,
      jurors,
      protocol: { kind: "vote", maxRounds: 0 },
      sensitivity: "public",
    })({ output: "x", criteria: "y" })
    // the vote settles on 9, but two-against-one is a ruling, not agreement
    expect(verdict.report.final[0]).toMatchObject({ method: "vote", score: 9 })
    expect(verdict).toMatchObject({ agreed: false, score: null, passed: false })
  })
})
