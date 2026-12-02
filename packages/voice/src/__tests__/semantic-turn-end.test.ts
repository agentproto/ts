import { describe, expect, it } from "vitest"
import {
  createSemanticTurnEnd,
  describeUtterance,
  SEMANTIC_TURN_END_DEFAULTS,
} from "../semantic-turn-end.js"

describe("describeUtterance", () => {
  it("marks a link word as an unfinished sentence", () => {
    const d = describeUtterance("I went to the", { lang: "en" })
    expect(d.endsWithLink).toBe(true)
    expect(d.clauseEnd).toBe(false)
  })

  it("closes on terminal punctuation", () => {
    const d = describeUtterance("That's all.", { lang: "en" })
    expect(d.clauseEnd).toBe(true)
    expect(d.endSignal).toBe(true)
  })

  it("treats a hesitation sound after a comma as unfinished (fr)", () => {
    const d = describeUtterance("Bon, euh.", { lang: "fr" })
    expect(d.endsWithLink).toBe(true)
  })

  it("detects thinking time", () => {
    const d = describeUtterance("Let me think.", { lang: "en" })
    expect(d.thinking).toBe(true)
    expect(d.clauseEnd).toBe(true)
  })

  it("detects a closing phrase", () => {
    const d = describeUtterance("I think it works.", { lang: "en" })
    expect(d.closure).toBe(true)
  })

  it("keeps structural fields for an unknown language", () => {
    const d = describeUtterance("hello.", { lang: "ja" })
    expect(d.clauseEnd).toBe(true)
    expect(d.endsWithLink).toBe(false)
    expect(d.endSignal).toBe(false)
  })

  it("counts words and last-sentence words", () => {
    const d = describeUtterance("One two. Three four five.", { lang: "en" })
    expect(d.words).toBe(5)
    expect(d.lastSentenceWords).toBe(3)
  })
})

describe("createSemanticTurnEnd", () => {
  const long =
    "The quarterly revenue numbers came in slightly above what we had expected overall today once again."

  it("commits after the no-text silence", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    expect(e.verdict({ text: "", silenceMs: 0 })).toMatchObject({
      action: "wait",
      reason: "no-text",
      holdMs: SEMANTIC_TURN_END_DEFAULTS.noTextMs,
    })
    expect(e.verdict({ text: "", silenceMs: SEMANTIC_TURN_END_DEFAULTS.noTextMs }).action).toBe("commit")
  })

  it("explicit end is the shortest wait", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    const v = e.verdict({ text: "That's all.", silenceMs: 0 })
    expect(v.reason).toBe("explicit-end")
    expect(v.holdMs).toBe(SEMANTIC_TURN_END_DEFAULTS.explicitEndMs)
    expect(v.action).toBe("wait")
  })

  it("thinking time holds the longest", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    const v = e.verdict({ text: "Let me think.", silenceMs: 0 })
    expect(v.reason).toBe("thinking-time")
    expect(v.holdMs).toBe(SEMANTIC_TURN_END_DEFAULTS.openMs)
  })

  it("a short closed answer stays open", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    const v = e.verdict({ text: "I deployed it.", silenceMs: 0 })
    expect(v.reason).toBe("short-answer-no-closing")
    expect(v.holdMs).toBe(SEMANTIC_TURN_END_DEFAULTS.shortOpenMs)
  })

  it("learns a shorter hold for short answers after clean turns", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    e.noteTurnEnd(false)
    e.noteTurnEnd(false)
    const v = e.verdict({ text: "I deployed it.", silenceMs: 0 })
    expect(v.reason).toBe("short-answer-learned")
    expect(v.holdMs).toBe(SEMANTIC_TURN_END_DEFAULTS.learnedShortMs)
  })

  it("waits at least as long as the longest resumed pause", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    e.noteResume(2000)
    const v = e.verdict({ text: long, silenceMs: 0 })
    expect(v.reason).toBe("complete-sentence+adaptive")
    expect(v.holdMs).toBe(Math.min(SEMANTIC_TURN_END_DEFAULTS.maxWaitMs, 2000 * SEMANTIC_TURN_END_DEFAULTS.adaptiveFactor))
  })

  it("the engine detector confirms a complete sentence", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    const v = e.verdict({ text: long, silenceMs: 0, engineEnded: true })
    expect(v.reason).toBe("complete-sentence+engine")
    expect(v.holdMs).toBe(SEMANTIC_TURN_END_DEFAULTS.closedMs)
  })

  it("never waits past maxWaitMs", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    const v = e.verdict({ text: "Let me think.", silenceMs: 0 })
    expect(v.holdMs).toBeLessThanOrEqual(SEMANTIC_TURN_END_DEFAULTS.maxWaitMs)
    const atMax = e.verdict({ text: "Let me think.", silenceMs: SEMANTIC_TURN_END_DEFAULTS.maxWaitMs })
    expect(atMax.action).toBe("commit")
  })

  it("accounts for the silence already measured", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    const v = e.verdict({ text: "That's all.", silenceMs: 100 })
    expect(v.waitMs).toBe(150)
    expect(v.action).toBe("wait")
  })

  it("reset forgets the learned state", () => {
    const e = createSemanticTurnEnd({ lang: "en" })
    e.noteTurnEnd(false)
    e.noteTurnEnd(false)
    e.noteResume(5000)
    e.reset()
    const v = e.verdict({ text: "I deployed it.", silenceMs: 0 })
    expect(v.reason).toBe("short-answer-no-closing")
  })
})
