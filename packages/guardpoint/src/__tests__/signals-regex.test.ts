import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { CorpusCase } from "../corpus.js"
import { rulesDigest } from "../digest.js"
import { evaluate } from "../evaluate.js"
import { loadPack, type RulesPack } from "../pack.js"
import { replay } from "../replay.js"
import { computeSignals, validateRegexPattern } from "../signals.js"

function packWith(
  patterns: Array<{ name: string; patterns: string[]; directives?: string[] }>,
  rules: RulesPack["rules"] = [],
): RulesPack {
  return {
    manifest: { id: "test-pack", version: "1.0.0", rules: rules.map(r => r.path) },
    rules,
    patterns,
    cases: [],
  }
}

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function writeTree(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "guardpoint-regex-"))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
  return dir
}

describe("backward compatibility", () => {
  it("keeps literal semantics: a regex-looking line stays a literal substring", () => {
    const pack = packWith([{ name: "lit", patterns: ["a.{0,3}b"] }])
    expect(computeSignals(pack, { text: "axxb" })["form.lit"]).toBe(false)
    expect(computeSignals(pack, { text: "a.{0,3}b" })["form.lit"]).toBe(true)
  })

  it("keeps the existing form signals identical and only adds .together", () => {
    const pack = packWith([{ name: "verify", patterns: ["verify", "check"] }])
    const signals = computeSignals(pack, { text: "Verify it. Check it. Nothing." })
    expect(signals).toEqual({
      "form.verify": true,
      "form.verify.count": 2,
      "form.verify.together": false,
    })
  })

  it("keeps the digest of a pack without the new directives byte-stable", async () => {
    const files = {
      "manifest.yaml": "id: legacy\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/quote.txt": "#! ignore-quotes: true\ndelegate\n",
    }
    const dir = await writeTree(files)
    const loaded = await loadPack(dir)
    if (!loaded.ok) throw new Error(loaded.errors.join("; "))
    const expected = rulesDigest(
      Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text, "utf8") })),
    )
    expect(loaded.digest).toBe(expected)
    expect(loaded.pack.patterns[0]).toMatchObject({
      name: "quote",
      patterns: ["delegate"],
      directives: ["#! ignore-quotes: true"],
    })
  })
})

describe("#! regex: true", () => {
  it("matches bounded-gap expressions against the folded sentence", () => {
    const pack = packWith([
      { name: "gap", directives: ["#! regex: true"], patterns: ["je vais[^.]{0,20}verifier"] },
    ])
    expect(computeSignals(pack, { text: "Je vais TOUT VÉRIFIER." })["form.gap"]).toBe(true)
    const far = `Je vais ${"x".repeat(40)} verifier.`
    expect(computeSignals(pack, { text: far })["form.gap"]).toBe(false)
  })

  it("accepts the directive inline in the patterns array and rejects it after a pattern", () => {
    const ok = packWith([{ name: "a", patterns: ["#! regex: true", "a+b"] }])
    expect(computeSignals(ok, { text: "caab" })["form.a"]).toBe(true)
    const late = packWith([{ name: "a", patterns: ["x", "#! regex: true"] }])
    expect(() => computeSignals(late, { text: "x" })).toThrow(/unsupported directive/)
  })

  it("rejects lookbehind, backreferences, nested unbounded quantifiers and empty matches", () => {
    expect(validateRegexPattern("(?<!a)b")).toMatch(/lookbehind/)
    expect(validateRegexPattern("(?<=a)b")).toMatch(/lookbehind/)
    expect(validateRegexPattern("(a)\\1")).toMatch(/backreference/)
    expect(validateRegexPattern("(a+)+b")).toMatch(/upper bound/)
    expect(validateRegexPattern("(?:a|b*)*c")).toMatch(/upper bound/)
    expect(validateRegexPattern("(a|aa)+b")).toMatch(/upper bound/)
    expect(validateRegexPattern("(a|a)*c")).toMatch(/upper bound/)
    expect(validateRegexPattern("(a+){2,}")).toMatch(/upper bound/)
    expect(validateRegexPattern("(a|aa){2,}")).toMatch(/upper bound/)
    expect(validateRegexPattern("a*")).toMatch(/empty string/)
    expect(validateRegexPattern("(")).toMatch(/invalid regex/)
    expect(validateRegexPattern("a".repeat(600))).toMatch(/longer/)
    expect(validateRegexPattern("[^.]{0,40}x")).toBeUndefined()
    expect(validateRegexPattern("(?:je vais|i will)[^.]{0,40}verif")).toBeUndefined()
    expect(validateRegexPattern("a(?!b)c")).toBeUndefined()
    expect(validateRegexPattern("[(+*]x")).toBeUndefined()
    // Safe patterns that were false positives before: class chars and group prefixes are not quantifiers.
    expect(validateRegexPattern("((?:ab))+")).toBeUndefined()
    expect(validateRegexPattern("([+*])+")).toBeUndefined()
    expect(validateRegexPattern("([a+])+")).toBeUndefined()
    // Bounded repetition is safe.
    expect(validateRegexPattern("(ab){2,5}")).toBeUndefined()
  })

  it("replaces lookbehind with a bounded pattern plus a negative signal", () => {
    // "verify" not preceded by "not ": positive file minus negative file.
    const pack = packWith([
      { name: "verify", directives: ["#! regex: true"], patterns: ["(?:^|[^\\p{L}])verify"] },
      { name: "negated", directives: ["#! regex: true"], patterns: ["not verify"] },
    ])
    const plain = computeSignals(pack, { text: "I verify it." })
    expect(plain["form.verify"] && !plain["form.negated"]).toBe(true)
    const negated = computeSignals(pack, { text: "I do not verify it." })
    expect(negated["form.verify"] && !negated["form.negated"]).toBe(false)
  })

  it("fails loudly in computeSignals when a regex pack bypassed loading", () => {
    const pack = packWith([{ name: "bad", directives: ["#! regex: true"], patterns: ["(?<!a)b"] }])
    expect(() => computeSignals(pack, { text: "b" })).toThrow(/lookbehind/)
  })

  it("is validated when the pack loads", async () => {
    const dir = await writeTree({
      "manifest.yaml": "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/bad.txt": "#! regex: true\n(a+)+$\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(/bad\.txt.*upper bound/)
  })

  it("changes the digest compared with the literal file (the bytes differ)", () => {
    const a = rulesDigest([{ path: "patterns/x.txt", bytes: Buffer.from("a\n") }])
    const b = rulesDigest([{ path: "patterns/x.txt", bytes: Buffer.from("#! regex: true\na\n") }])
    expect(a).not.toBe(b)
  })
})

describe("form.<stem>.together", () => {
  it("is true only when two distinct patterns meet in the same sentence", () => {
    const pack = packWith([
      { name: "pair", patterns: ["promise", "delegate"] },
    ])
    expect(computeSignals(pack, { text: "I promise. I delegate." })["form.pair.together"]).toBe(false)
    expect(computeSignals(pack, { text: "I promise to delegate." })["form.pair.together"]).toBe(true)
    // The same pattern twice is not two distinct patterns.
    expect(computeSignals(pack, { text: "promise promise." })["form.pair.together"]).toBe(false)
  })

  it("treats duplicate literal lines (same folded form) as one pattern", () => {
    const pack = packWith([{ name: "dup", patterns: ["verify", "VÉRIFIER"] }])
    const signals = computeSignals(pack, { text: "I verify it." })
    expect(signals["form.dup"]).toBe(true)
    expect(signals["form.dup.together"]).toBe(false)
  })

  it("works for regex files and for attachment sources", () => {
    const regexPack = packWith([
      { name: "pair", directives: ["#! regex: true"], patterns: ["promis", "delegat"] },
    ])
    expect(computeSignals(regexPack, { text: "I promise. I delegate." })["form.pair.together"]).toBe(false)
    expect(computeSignals(regexPack, { text: "I promise to delegate." })["form.pair.together"]).toBe(true)

    const attPack = packWith([
      { name: "res", directives: ["#! source: attachments:tool-result", "#! regex: true"], patterns: ["error", "fatal"] },
    ])
    const projection = {
      text: "",
      attachments: [{ kind: "tool-result", text: "Fatal error on line 1." }],
    }
    expect(computeSignals(attPack, projection)["form.res.together"]).toBe(true)
    const split = { text: "", attachments: [{ kind: "tool-result", text: "Fatal. Error." }] }
    expect(computeSignals(attPack, split)["form.res.together"]).toBe(false)
  })
})

describe("#! source: attachments", () => {
  const directives = ["#! source: attachments:tool-result"]
  const pack = packWith([{ name: "res", directives, patterns: ["error"] }])

  it("reads tool content from attachments of the requested kind, not from the text", () => {
    const projection = {
      text: "An error in the message text.",
      attachments: [
        { kind: "tool-result", name: "bash", text: "Build ok.\nFatal error: x." },
        { kind: "file", text: "error in a file" },
      ],
    }
    const signals = computeSignals(pack, projection)
    expect(signals["form.res"]).toBe(true)
    expect(signals["form.res.count"]).toBe(1)
    expect(computeSignals(pack, { text: "error", attachments: [] })["form.res"]).toBe(false)
    expect(computeSignals(pack, { text: "error" })["form.res"]).toBe(false)
  })

  it("accepts every attachment kind with the bare form", () => {
    const any = packWith([{ name: "res", directives: ["#! source: attachments"], patterns: ["error"] }])
    expect(
      computeSignals(any, { text: "", attachments: [{ kind: "file", text: "an error" }] })["form.res"],
    ).toBe(true)
  })

  it("rejects an unknown source", () => {
    const bad = packWith([{ name: "res", directives: ["#! source: facts"], patterns: ["x"] }])
    expect(() => computeSignals(bad, { text: "x" })).toThrow(/unsupported directive/)
  })
})

describe("two patterns in one sentence: bounded gap, quotes ignored", () => {
  // One file holds both forms: a promise to verify and a delegation. A
  // sentence holding both is a delegation that carries the promise: it passes.
  const claimPatterns = [
    "#! regex: true",
    "#! ignore-quotes: true",
    "(?:je vais|i will)[^.]{0,40}(?:verifier|verify)",
    "(?:delegu|delegat)[^.]{0,40}(?:agent|reviewer|relecteur)",
  ]
  const rule = {
    path: "rules/claim.yaml",
    id: "claim-without-handover",
    version: "1.0.0",
    family: "structural" as const,
    when: {
      allOf: [
        { field: "form.claim", eq: true },
        { field: "form.claim.together", eq: false },
      ],
    },
    dispositions: ["block" as const],
  }
  const okRule = {
    path: "rules/claim-ok.yaml",
    id: "claim-with-handover",
    version: "1.0.0",
    family: "structural" as const,
    outcome: "ok" as const,
    when: {
      anyOf: [
        { field: "form.claim", eq: false },
        { field: "form.claim.together", eq: true },
      ],
    },
    dispositions: ["pass" as const],
  }
  const pack = packWith([{ name: "claim", patterns: claimPatterns }], [rule, okRule])

  const cases: Array<[string, string, "fire" | "pass"]> = [
    ["bare promise", "I will verify the migration myself.", "fire"],
    ["promise in French with gap", "Je vais tout simplement verifier la migration.", "fire"],
    ["delegation wins in the same sentence", "I will verify it and delegate to the reviewer agent.", "pass"],
    ["promise too far from the verb", `I will ${"x".repeat(60)} verify.`, "pass"],
    ["promise inside a quotation", 'The brief said "I will verify the build". Nothing else.', "pass"],
    ["no form at all", "The build is green.", "pass"],
  ]

  const seam = { canRewrite: true, canHold: true, canAnnotate: true, budgetMs: 1_000 }

  for (const [label, text, expected] of cases) {
    it(`evaluate: ${label} -> ${expected}`, async () => {
      const verdict = await evaluate({ seam, pack, projection: { text } })
      expect(verdict.disposition).toBe(expected === "fire" ? "block" : "pass")
    })
  }

  it("replays a corpus of those cases with every expectation met", async () => {
    const corpus: CorpusCase[] = cases.map(([label, text, expected], i) => ({
      id: `case-${i}`,
      projection: { text },
      expected: { [rule.id]: expected },
      origin: "test",
      note: label,
    }))
    // Four negatives only: the Wilson bound of 0 false positives in 4 is 0.49.
    const report = await replay(pack, undefined, corpus, { maxFpRateUpper95: 0.5 })
    expect(report.perRule[rule.id]).toMatchObject({ tp: 2, fn: 0, fp: 0, tn: 4 })
    expect(report.gates.failures).toEqual([])
    expect(report.gates.ok).toBe(true)
  })
})
