import { describe, expect, it } from "vitest"
import type { RulesPack } from "../pack.js"
import { computeSignals, fold, LIMITS, project, splitSentences } from "../signals.js"

function packWith(patterns: Array<{ name: string; patterns: string[] }>): RulesPack {
  return {
    manifest: { id: "test-pack", version: "1.0.0", rules: [] },
    rules: [],
    patterns,
    cases: [],
  }
}

describe("fold", () => {
  it("folds case, diacritics and ligatures before pattern matching", () => {
    const pack = packWith([
      { name: "verify", patterns: ["verifier", "verify"] },
      { name: "work", patterns: ["oeuvre"] },
    ])

    expect(fold("VÉRIFIER")).toBe("verifier")
    expect(fold("œuvre")).toBe("oeuvre")

    const accented = computeSignals(pack, { text: "Je vais VÉRIFIER ça" })
    expect(accented["form.verify"]).toBe(true)
    expect(accented["form.verify.count"]).toBe(1)

    expect(computeSignals(pack, { text: "VERIFY" })["form.verify"]).toBe(true)
    expect(computeSignals(pack, { text: "une œuvre" })["form.work"]).toBe(true)
  })
})

describe("splitSentences", () => {
  it("splits after a period followed by a space", () => {
    expect(splitSentences("First sentence. Second sentence.")).toEqual([
      "First sentence.",
      "Second sentence.",
    ])
  })

  it("splits after a period at the very end", () => {
    expect(splitSentences("Just one.")).toEqual(["Just one."])
  })

  it("does not split a period glued inside numbers or words", () => {
    expect(splitSentences("Version 3.5 and v1.2 then file.txt is done.")).toEqual([
      "Version 3.5 and v1.2 then file.txt is done.",
    ])
  })

  it("splits a period with no space before a line break", () => {
    expect(splitSentences("First.\nSecond")).toEqual(["First.", "Second"])
  })

  it("ends a sentence at a line break", () => {
    expect(splitSentences("First line\nSecond line")).toEqual(["First line", "Second line"])
  })

  it("returns an empty array for an empty string", () => {
    expect(splitSentences("")).toEqual([])
  })

  it("keeps closing quotation marks with the sentence they end", () => {
    expect(splitSentences("Il dit « Fin. » puis continue. OK")).toEqual([
      "Il dit « Fin. »",
      "puis continue.",
      "OK",
    ])
  })

  it("starts a new sentence at a straight quote opening the next sentence", () => {
    expect(splitSentences('He said no. "Go now." she said.')).toEqual([
      "He said no.",
      '"Go now."',
      "she said.",
    ])
    expect(splitSentences('First sentence. "Second" sentence.')).toEqual([
      "First sentence.",
      '"Second" sentence.',
    ])
  })

  it("starts a new sentence at a curly quote opening the next sentence", () => {
    expect(splitSentences("He said no. “Go now.” she said.")).toEqual([
      "He said no.",
      "“Go now.”",
      "she said.",
    ])
  })

  it("starts a new sentence at a guillemet opening the next sentence", () => {
    expect(splitSentences("Il dit non. « Va maintenant. »")).toEqual([
      "Il dit non.",
      "« Va maintenant. »",
    ])
  })
})

describe("computeSignals quotations", () => {
  it("excludes quoted spans when the directive is present", () => {
    const pack = packWith([
      { name: "delegate", patterns: ["#! ignore-quotes: true", "delegate"] },
    ])

    const signals = computeSignals(pack, {
      text: 'He wrote "please delegate this". She said « delegate it ». Then “delegate”.',
    })
    expect(signals["form.delegate"]).toBe(false)
    expect(signals["form.delegate.count"]).toBe(0)
  })

  it("keeps quoted spans when the directive is absent", () => {
    const pack = packWith([{ name: "delegate", patterns: ["delegate"] }])

    const signals = computeSignals(pack, { text: 'He wrote "please delegate this".' })
    expect(signals["form.delegate"]).toBe(true)
    expect(signals["form.delegate.count"]).toBe(1)
  })

  it("throws on an unknown directive", () => {
    const pack = packWith([
      { name: "r1-delegation.txt", patterns: ["#! ignore-quotes: false", "delegate"] },
    ])

    expect(() => computeSignals(pack, { text: "delegate" })).toThrow(/r1-delegation\.txt/)
  })

  it("replaces removed adjacent quoted spans with spaces instead of gluing tokens", () => {
    const pack = packWith([
      { name: "joiner", patterns: ["#! ignore-quotes: true", "beforeafter"] },
    ])

    expect(
      computeSignals(pack, { text: 'before"one""two"after' })["form.joiner"],
    ).toBe(false)
  })

  it("keeps text after an unmatched straight quote", () => {
    const pack = packWith([
      { name: "delegate", patterns: ["#! ignore-quotes: true", "delegate"] },
    ])

    const signals = computeSignals(pack, {
      text: 'He said "ignored" and "delegate remains',
    })
    expect(signals["form.delegate"]).toBe(true)
    expect(signals["form.delegate.count"]).toBe(1)
  })
})

describe("computeSignals matching", () => {
  it("does not match a pattern inside a word", () => {
    const pack = packWith([{ name: "chat", patterns: ["chat"] }])

    expect(computeSignals(pack, { text: "une chatte" })["form.chat"]).toBe(false)
    expect(computeSignals(pack, { text: "un chat." })["form.chat"]).toBe(true)
  })

  it("does not find a pattern spanning two sentences", () => {
    const pack = packWith([{ name: "delegate", patterns: ["delegate this"] }])

    const signals = computeSignals(pack, { text: "please delegate. This is separate." })
    expect(signals["form.delegate"]).toBe(false)
    expect(signals["form.delegate.count"]).toBe(0)
  })

  it("returns false forms and still copies facts for empty text", () => {
    const pack = packWith([{ name: "delegate", patterns: ["delegate"] }])

    const signals = computeSignals(pack, {
      text: "",
      facts: {
        privileged: true,
        attachments: ["a.txt", "b.txt"],
        turns: 3,
      },
    })
    expect(signals["form.delegate"]).toBe(false)
    expect(signals["form.delegate.count"]).toBe(0)
    expect(signals.privileged).toBe(true)
    expect(signals.attachments).toBe(2)
    expect(signals.turns).toBe(3)
  })

  it("cuts too-long text at LIMITS.textChars and flags truncation", () => {
    const projection = project({ text: "a".repeat(LIMITS.textChars + 25) })
    expect(projection.text).toHaveLength(LIMITS.textChars)
    expect(projection.truncated).toBe(true)
    expect(project({ text: "short" }).truncated).toBe(false)

    const pack = packWith([{ name: "chat", patterns: ["chat"] }])
    const signals = computeSignals(pack, {
      text: "a".repeat(LIMITS.textChars) + " chat",
    })
    expect(signals["form.chat"]).toBe(false)
  })

  it("combines two concordant form signals with a boolean fact and exact counts", () => {
    const pack = packWith([
      { name: "delegation", patterns: ["delegate"] },
      { name: "credentials", patterns: ["password"] },
    ])

    const signals = computeSignals(pack, {
      text: "Please delegate this. Do not share the password. Delegate again.",
      facts: { privileged: true },
    })
    expect(signals["form.delegation"]).toBe(true)
    expect(signals["form.credentials"]).toBe(true)
    expect(signals.privileged).toBe(true)
    expect(signals["form.delegation.count"]).toBe(2)
    expect(signals["form.credentials.count"]).toBe(1)
  })

  it("counts a pattern found in two different sentences as 2", () => {
    const pack = packWith([{ name: "chat", patterns: ["chat"] }])

    const signals = computeSignals(pack, { text: "Un chat dort. Encore un chat." })
    expect(signals["form.chat"]).toBe(true)
    expect(signals["form.chat.count"]).toBe(2)
  })

  it("applies letter boundaries only to letter edges of the pattern", () => {
    const pack = packWith([{ name: "call", patterns: ["(delegate)"] }])

    expect(computeSignals(pack, { text: "foo(delegate)" })["form.call"]).toBe(true)
  })
})
