import { describe, expect, it } from "vitest"
import { JuryRequestError, createMemoryJournal, parseBallot, runJury } from "../index.js"
import { SUBJECT_TEXT, ballotText, criteria, debateText, fakePort, makeRequest } from "./fake.js"

const blindOf = (accuracy: number, clarity = 3) => ballotText({ accuracy, clarity }, "grounded in the text")

/** A juror that holds a blind score and follows a plan per round. */
function juror(start: number, plan: Record<number, { score: number; argument?: string; replyTo?: string }> = {}) {
  let current = start
  return (call: { phase: string; round: number; prompt: string }) => {
    if (call.phase === "blind") return blindOf(start)
    const move = plan[call.round]
    return debateText(call.prompt, (cid) => {
      if (cid === "accuracy" && move && move.score !== current) {
        current = move.score
        return { action: "revise", ...move }
      }
      return { action: "keep", score: cid === "accuracy" ? current : 3 }
    })
  }
}

describe("deliberation", () => {
  it("a deceived juror is corrected by the debate", async () => {
    const port = fakePort({
      "juror-a": juror(2),
      "juror-b": juror(2),
      "juror-c": juror(4, { 1: { score: 2, argument: "the text says nothing of the kind", replyTo: "juror-a" } }),
    })
    const report = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"], { anonymize: false }), { juror: port, seed: 1 })
    expect(report.status).toBe("consensus")
    const acc = report.final.find((f) => f.criterion === "accuracy")
    expect(acc).toMatchObject({ score: 2, agreed: true, method: "consensus" })
    expect(report.blind["juror-c"]?.[0]?.score).toBe(4)
    expect(report.changes).toHaveLength(1)
    expect(report.changes[0]).toMatchObject({ jurorId: "juror-c", from: 4, to: 2, unexplained: false })
    expect(report.changes[0]?.movedToward).toBe("juror-a")
    expect(report.debate).toHaveLength(1)
  })

  it("a confident and wrong juror that nobody follows stays a disagreement, with evidence marked", async () => {
    const long = "x".repeat(400)
    const port = fakePort({
      "juror-a": (call) =>
        call.phase === "blind"
          ? ballotText({ accuracy: 4, clarity: 3 }, long, "Water boils at 40 degrees")
          : debateText(call.prompt, (cid) => ({ action: "keep", score: cid === "accuracy" ? 4 : 3, argument: long })),
      "juror-b": juror(2),
      "juror-c": juror(2),
    })
    const report = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), { juror: port, seed: 3 })
    expect(report.final.find((f) => f.criterion === "accuracy")).toMatchObject({ score: null, agreed: false })
    expect(report.final.find((f) => f.criterion === "clarity")).toMatchObject({ score: 3, agreed: true })
    expect(report.status).toBe("partial")
    expect(report.disagreements[0]?.positions).toHaveLength(3)
    const reveal = port.calls.find((c) => c.jurorId === "juror-b" && c.phase === "debate")
    expect(reveal?.prompt).toContain("[quote not found]")
    expect(reveal?.prompt).toContain("[quote verified]")
    expect(reveal?.prompt).not.toContain("x".repeat(200))
    expect(reveal?.prompt).not.toContain("juror-a")
    expect(report.debate).toHaveLength(1) // nobody moved: stop
    expect(report.stopReason).toBe("no-movement")
  })

  it("shows each reader the table in its own order", async () => {
    const ids = ["juror-a", "juror-b", "juror-c", "juror-d", "juror-e"]
    const port = fakePort(Object.fromEntries(ids.map((id, i) => [id, juror(i % 5)])))
    await runJury(makeRequest(ids, { maxRounds: 1 }), { juror: port, seed: 7 })
    const orders = new Set(
      port.calls
        .filter((c) => c.phase === "debate")
        .map((c) => [...c.prompt.matchAll(/(You|Juror [A-E]):/g)].map((m) => m[1]).join(","))
    )
    expect(orders.size).toBeGreaterThan(1)
  })

  it("a block that lasts two rounds ends at maxRounds as a disagreement", async () => {
    const port = fakePort({
      "juror-a": juror(1, { 1: { score: 2, argument: "closer" }, 2: { score: 3, argument: "closer again" } }),
      "juror-b": juror(5),
      "juror-c": juror(5),
    })
    const report = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), { juror: port, seed: 1 })
    expect(report.debate).toHaveLength(2)
    expect(report.final.find((f) => f.criterion === "accuracy")).toMatchObject({ score: null, agreed: false })
    expect(report.status).toBe("partial")
    expect(port.calls.filter((c) => c.jurorId === "juror-a")).toHaveLength(3)
  })

  it("a juror lost at round 1 keeps its blind ballot but leaves the computation", async () => {
    const port = fakePort({
      "juror-a": juror(2),
      "juror-b": juror(4, { 1: { score: 2, argument: "agree with the text", replyTo: "A" } }),
      "juror-c": (call) => (call.phase === "blind" ? blindOf(5) : "no json here"),
    })
    const report = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), { juror: port, seed: 2 })
    expect(report.dropped).toMatchObject([{ jurorId: "juror-c", round: 1, class: "invalid-json" }])
    expect(report.blind["juror-c"]).toBeDefined()
    expect(report.final.find((f) => f.criterion === "accuracy")).toMatchObject({ score: 2, agreed: true })
    expect(report.status).toBe("consensus")
    // the retry at a debate round asks for the same table again
    const retry = port.calls.find((c) => c.jurorId === "juror-c" && c.retry)
    expect(retry?.round).toBe(1)
    expect(retry?.prompt).toContain("same table again")
  })

  it("is incomplete when too few jurors remain", async () => {
    const port = fakePort({
      "juror-a": juror(2),
      "juror-b": juror(3),
      "juror-c": (call) => (call.phase === "blind" ? blindOf(5) : ""),
    })
    const report = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"], { minJurors: 3 }), { juror: port })
    expect(report.status).toBe("incomplete")
    expect(report.final.every((f) => f.score === null && !f.agreed)).toBe(true)
  })

  it("rejects a whole ballot with a missing criterion", async () => {
    const bad = JSON.stringify({ scores: [{ criterion: "accuracy", score: 3, reason: "r", quotes: ["The cat sat on the mat."] }] })
    const direct = parseBallot(bad, "juror-a", criteria, SUBJECT_TEXT)
    expect(direct).toMatchObject({ ok: false, class: "schema" })
    const offScale = parseBallot(blindOf(9), "juror-a", criteria, SUBJECT_TEXT)
    expect(offScale).toMatchObject({ ok: false, class: "schema" })

    const port = fakePort({ "juror-a": () => blindOf(3), "juror-b": () => blindOf(3), "juror-c": () => bad })
    const report = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), { juror: port })
    expect(report.blind["juror-c"]).toBeUndefined()
    expect(report.dropped).toMatchObject([{ jurorId: "juror-c", round: 0, class: "schema" }])
    expect(port.calls.filter((c) => c.jurorId === "juror-c")).toHaveLength(2) // one retry only
    expect(report.status).toBe("consensus")
  })

  it("reads a ballot wrapped in a code block, and repairs on the single retry", async () => {
    let n = 0
    const port = fakePort({
      "juror-a": () => "Here you go:\n```json\n" + blindOf(3) + "\n```\nHope it helps.",
      "juror-b": () => (n++ === 0 ? "oops" : blindOf(3)),
    })
    const report = await runJury(makeRequest(["juror-a", "juror-b"]), { juror: port })
    expect(report.status).toBe("consensus")
    expect(report.dropped).toHaveLength(0)
  })

  it("flags a change made without a reason", async () => {
    const port = fakePort({
      "juror-a": juror(2),
      "juror-b": juror(2),
      "juror-c": juror(4, { 1: { score: 2 } }),
    })
    const report = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), { juror: port, seed: 5 })
    expect(report.changes[0]).toMatchObject({ jurorId: "juror-c", unexplained: true, reason: null })
    expect(report.debate[0]?.responses.some((r) => r.unexplained)).toBe(true)
    expect(report.influence.totalMoves).toBe(1)
  })

  it("never returns an average as agreement", async () => {
    const port = fakePort({ "juror-a": juror(2), "juror-b": juror(5) })
    const report = await runJury(makeRequest(["juror-a", "juror-b"], { maxRounds: 1 }), { juror: port })
    expect(report.reference.accuracy).toEqual({ mean: 3.5, median: 3.5 })
    const acc = report.final.find((f) => f.criterion === "accuracy")
    expect(acc).toMatchObject({ score: null, agreed: false, range: [2, 5] })
    for (const f of report.final) if (f.score !== null) expect([2, 3, 5]).toContain(f.score)
  })

  it("uses the lower median when scores differ within the tolerance", async () => {
    const port = fakePort({ "juror-a": juror(2), "juror-b": juror(3) })
    const report = await runJury(makeRequest(["juror-a", "juror-b"], { tolerance: 1 }), { juror: port })
    expect(report.final.find((f) => f.criterion === "accuracy")).toMatchObject({ score: 2, agreed: true })
    expect(report.debate).toHaveLength(0)
  })
})

describe("variants", () => {
  it("a tie in a vote is a disagreement, not an average", async () => {
    const two = await runJury(makeRequest(["juror-a", "juror-b"], { kind: "vote", maxRounds: 0 }), {
      juror: fakePort({ "juror-a": juror(1), "juror-b": juror(4) }),
    })
    expect(two.final.find((f) => f.criterion === "accuracy")).toMatchObject({ score: null, agreed: false })
    const three = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"], { kind: "vote", maxRounds: 0 }), {
      juror: fakePort({ "juror-a": juror(1), "juror-b": juror(3), "juror-c": juror(5) }),
    })
    expect(three.final.find((f) => f.criterion === "accuracy")).toMatchObject({ score: null, agreed: false })
  })

  it("a vote with a strict majority wins and lists the dissent", async () => {
    const report = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"], { kind: "vote", maxRounds: 0 }), {
      juror: fakePort({ "juror-a": juror(4), "juror-b": juror(4), "juror-c": juror(1) }),
    })
    const acc = report.final.find((f) => f.criterion === "accuracy")
    expect(acc).toMatchObject({ score: 4, agreed: true, method: "vote" })
    expect(acc?.dissent).toMatchObject([{ jurorId: "juror-c", score: 1 }])
  })

  it("a chair rules on the open criteria and justifies it", async () => {
    const port = fakePort({
      "juror-a": juror(1),
      "juror-b": juror(5),
      "juror-chair": (call) =>
        JSON.stringify({ rulings: [{ criterion: "accuracy", score: 2, justification: "the text supports 2" }] }) +
        (call.phase === "chair" ? "" : "?"),
    })
    const request = makeRequest(["juror-a", "juror-b"], { kind: "chair", maxRounds: 0 })
    request.jurors = [...(request.jurors ?? []), { id: "juror-chair", role: "chair", exposure: "local" }]
    const report = await runJury(request, { juror: port })
    expect(report.final.find((f) => f.criterion === "accuracy")).toMatchObject({ score: 2, agreed: true, method: "chair" })
    expect(port.calls.filter((c) => c.jurorId === "juror-chair")).toHaveLength(1)
    expect(report.blind["juror-chair"]).toBeUndefined()
  })

  it("leaves criteria open, without throwing, when the chair is removed by policy", async () => {
    const port = fakePort({ "juror-a": juror(1), "juror-b": juror(5), "juror-chair": () => "never called" })
    const build = () => {
      const r = makeRequest(["juror-a", "juror-b"], { kind: "chair", maxRounds: 0 })
      r.jurors = [...(r.jurors ?? []), { id: "juror-chair", role: "chair", model: "model-x", exposure: "third-party" }]
      return r
    }
    const excluded = build()
    excluded.exclude = ["model-x"]
    const r1 = await runJury(excluded, { juror: port })
    expect(r1.dropped).toMatchObject([{ jurorId: "juror-chair", class: "policy" }])
    expect(r1.final.find((f) => f.criterion === "accuracy")).toMatchObject({ score: null, agreed: false, method: null })
    expect(r1.status).toBe("partial")

    const priv = build()
    priv.subject.sensitivity = "private"
    priv.jurors = priv.jurors?.map((j) => (j.id === "juror-chair" ? j : { ...j, exposure: "local" as const }))
    const r2 = await runJury(priv, { juror: port }) // default allowExposure: local only
    expect(r2.dropped).toMatchObject([{ jurorId: "juror-chair", class: "policy" }])
    expect(r2.final.find((f) => f.criterion === "accuracy")?.agreed).toBe(false)
    expect(port.calls.some((c) => c.jurorId === "juror-chair")).toBe(false)
  })

  it("stops the debate when the spending cap is crossed mid-debate", async () => {
    const toggler = (start: number) => {
      let current = start
      return (call: { phase: string; prompt: string }) => {
        if (call.phase === "blind") return { ok: true as const, text: blindOf(start), cost: { usd: 0.0001, billing: "metered" as const } }
        const next = current === 1 ? 2 : 1
        const text = debateText(call.prompt, (cid) =>
          cid === "accuracy" ? { action: "revise", score: (current = next), argument: "moving" } : { action: "keep", score: 3 }
        )
        return { ok: true as const, text, cost: { usd: 0.5, billing: "metered" as const } }
      }
    }
    const still = (start: number) => (call: { phase: string; prompt: string }) =>
      call.phase === "blind"
        ? { ok: true as const, text: blindOf(start), cost: { usd: 0.0001, billing: "metered" as const } }
        : {
            ok: true as const,
            text: debateText(call.prompt, (cid) => ({ action: "keep", score: cid === "accuracy" ? start : 3 })),
            cost: { usd: 0.5, billing: "metered" as const },
          }
    const port = fakePort({ "juror-a": toggler(1), "juror-b": still(5), "juror-c": still(4) })
    const report = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"], { maxRounds: 3, maxCostUsd: 0.001 }), { juror: port })
    expect(report.stopReason).toBe("cost-cap")
    expect(report.debate).toHaveLength(1)
    expect(report.cost.totalUsd).toBeGreaterThan(1)
    expect(report.status).toBe("partial")
  })

  it("tells jurors that only the parts are quotable, not the context", async () => {
    const port = fakePort({ "juror-a": () => blindOf(3), "juror-b": () => blindOf(3) })
    const request = makeRequest(["juror-a", "juror-b"])
    request.subject.context = "some background"
    await runJury(request, { juror: port })
    expect(port.calls[0]?.prompt).toContain("do not quote it): some background")
  })

  it("does not leak abort listeners across calls", async () => {
    const proto = EventTarget.prototype
    const add = proto.addEventListener
    const remove = proto.removeEventListener
    let live = 0
    proto.addEventListener = function (this: EventTarget, type: string, ...rest: never[]) {
      if (type === "abort") live++
      return (add as (...a: unknown[]) => void).call(this, type, ...rest)
    } as never
    proto.removeEventListener = function (this: EventTarget, type: string, ...rest: never[]) {
      if (type === "abort") live--
      return (remove as (...a: unknown[]) => void).call(this, type, ...rest)
    } as never
    try {
      const port = fakePort({ "juror-a": juror(2), "juror-b": juror(2), "juror-c": juror(2) })
      await runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), { juror: port })
    } finally {
      proto.addEventListener = add
      proto.removeEventListener = remove
    }
    expect(live).toBe(0)
  })

  it("blind-only stops after the blind round and says what would escalate", async () => {
    const port = fakePort({ "juror-a": juror(1), "juror-b": juror(5) })
    const report = await runJury(
      makeRequest(["juror-a", "juror-b"], { kind: "blind-only", escalate: "on-disagreement", escalateThreshold: 2 }),
      { juror: port }
    )
    expect(report.debate).toHaveLength(0)
    expect(report.escalation).toEqual({ triggered: true, criteria: ["accuracy"] })
    expect(port.calls.every((c) => c.phase === "blind")).toBe(true)
  })

  it("on-disagreement only debates criteria beyond the threshold", async () => {
    const port = fakePort({
      "juror-a": (call) => (call.phase === "blind" ? ballotText({ accuracy: 2, clarity: 1 }) : debateText(call.prompt, () => ({ action: "keep", score: 2 }))),
      "juror-b": (call) => (call.phase === "blind" ? ballotText({ accuracy: 2, clarity: 2 }) : debateText(call.prompt, () => ({ action: "keep", score: 2 }))),
    })
    const report = await runJury(makeRequest(["juror-a", "juror-b"], { escalate: "on-disagreement", escalateThreshold: 1 }), { juror: port })
    expect(report.debate).toHaveLength(0)
    expect(report.final.find((f) => f.criterion === "clarity")).toMatchObject({ score: null, agreed: false })
  })
})

describe("data leaving the process", () => {
  it("never sends a private subject to a juror that is not allowed", async () => {
    const port = fakePort({ "juror-a": () => blindOf(3), "juror-b": () => blindOf(3), "juror-c": () => blindOf(3) })
    const request = makeRequest(["juror-a", "juror-b", "juror-c"], { allowExposure: ["local", "first-party"] })
    request.subject.sensitivity = "private"
    request.jurors = [
      { id: "juror-a", exposure: "local" },
      { id: "juror-b", exposure: "first-party" },
      { id: "juror-c", exposure: "third-party" },
    ]
    const report = await runJury(request, { juror: port })
    expect(port.calls.some((c) => c.jurorId === "juror-c")).toBe(false)
    expect(report.dropped).toMatchObject([{ jurorId: "juror-c", class: "policy" }])
    expect(report.recipients.map((r) => r.jurorId).sort()).toEqual(["juror-a", "juror-b"])
  })

  it("leaves out excluded models", async () => {
    const port = fakePort({ "juror-a": () => blindOf(3), "juror-b": () => blindOf(3), "juror-c": () => blindOf(3) })
    const request = makeRequest(["juror-a", "juror-b", "juror-c"], {}, { exclude: ["model-x"] })
    request.jurors = [{ id: "juror-a" }, { id: "juror-b" }, { id: "juror-c", model: "model-x" }] as never
    const report = await runJury(request, { juror: port })
    expect(report.dropped).toMatchObject([{ jurorId: "juror-c", class: "policy" }])
    expect(port.calls.some((c) => c.jurorId === "juror-c")).toBe(false)
  })
})

describe("journal and resume", () => {
  it("writes whole rounds and resumes after an interruption without replaying them", async () => {
    const mk = (hang: boolean, ctl?: AbortController) =>
      fakePort({
        "juror-a": juror(2),
        "juror-b": juror(2),
        "juror-c": (call) => {
          if (call.phase === "debate" && hang) {
            ctl?.abort()
            return new Promise<string>(() => {})
          }
          return juror(4, { 1: { score: 2, argument: "the text is plain", replyTo: "A" } })(call)
        },
      })
    const journal = createMemoryJournal()
    const ctl = new AbortController()
    const first = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), {
      juror: mk(true, ctl),
      journal,
      signal: ctl.signal,
      seed: 4,
    })
    expect(first.status).toBe("interrupted")
    const kinds = journal.turns.map((t) => t.meta?.kind)
    expect(kinds).toContain("round-end")
    expect(journal.turns.filter((t) => t.meta?.kind === "round-end")).toHaveLength(1) // blind only

    await expect(runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), { juror: mk(false), journal })).rejects.toThrow(
      JuryRequestError
    )

    const port = mk(false)
    const resumed = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), { juror: port, journal, resume: true, seed: 4 })
    expect(port.calls.every((c) => c.phase === "debate")).toBe(true)
    expect(port.calls.every((c) => c.freshSession)).toBe(true)
    expect(port.calls[0]?.context).toContain("Your blind ballot")

    const clean = await runJury(makeRequest(["juror-a", "juror-b", "juror-c"]), { juror: mk(false), seed: 4 })
    expect(resumed.status).toBe("consensus")
    expect(resumed.final).toEqual(clean.final)
    expect(resumed.blind).toEqual(clean.blind)
  })

  it("refuses a journal made for another subject", async () => {
    const journal = createMemoryJournal()
    const port = fakePort({ "juror-a": () => blindOf(3), "juror-b": () => blindOf(3) })
    await runJury(makeRequest(["juror-a", "juror-b"]), { juror: port, journal })
    const other = makeRequest(["juror-a", "juror-b"])
    other.subject.title = "Another"
    await expect(runJury(other, { juror: port, journal, resume: true })).rejects.toThrow(/different subject/)
  })
})

describe("request", () => {
  it("needs a threshold for on-disagreement and resolved jurors", async () => {
    const port = fakePort({})
    await expect(runJury(makeRequest(["a", "b"], { escalate: "on-disagreement" }), { juror: port })).rejects.toThrow(JuryRequestError)
    const named = makeRequest(["a", "b"])
    delete (named as { jurors?: unknown }).jurors
    ;(named as { jury?: string }).jury = "default"
    await expect(runJury(named, { juror: port })).rejects.toThrow(/resolved/)
  })
})
