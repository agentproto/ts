import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { evaluate } from "../evaluate.js"
import { loadPack, type RulesPack } from "../pack.js"
import { computeSignals, findPatternExcerpt, LIMITS, type Projection } from "../signals.js"

function packWith(
  patterns: Array<{ name: string; patterns: string[]; directives?: string[] }>,
  rules: RulesPack["rules"] = [],
): RulesPack {
  return {
    manifest: { id: "test-pack", version: "1.0.0", rules: rules.map(rule => rule.path) },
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
  const dir = await mkdtemp(join(tmpdir(), "guardpoint-regex-from-"))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
  return dir
}

const manifest = "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n"
const patternFiles = { "patterns/claim.txt": "#! regex-from: claim_forms\n" }
const forms = ["(?:je vais|i will)[^.]{0,40}(?:verifier|verify)", "(?:delegu|delegat)[^.]{0,40}(?:agent|reviewer|relecteur)"]

describe("#! regex-from: <fact>", () => {
  it("matches the same sentences as an equivalent static regex file and contributes the same derived signals", () => {
    const fromFact = packWith([{
      name: "claim",
      directives: ["#! regex-from: claim_forms"],
      patterns: [],
    }])
    const staticPack = packWith([{ name: "claim", directives: ["#! regex: true"], patterns: forms }])
    for (const projection of [
      { text: "Je vais TOUT VÉRIFIER.", facts: { claim_forms: forms } },
      { text: "I will delegate to the reviewer.", facts: { claim_forms: forms } },
      { text: "Je vais verifier. Deleguer a un agent.", facts: { claim_forms: forms } },
      { text: "Nothing relevant here.", facts: { claim_forms: forms } },
    ]) {
      expect(computeSignals(fromFact, projection)).toEqual(computeSignals(staticPack, projection))
    }
  })

  it("resolves the fact from directives alone in a hand-built pack", () => {
    const pack = packWith([{
      name: "claim",
      directives: ["#! regex-from: claim_forms"],
      patterns: [],
    }])
    expect(computeSignals(pack, {
      text: "I will delegate to the reviewer.",
      facts: { claim_forms: forms },
    })["form.claim"]).toBe(true)
    expect(() => computeSignals(pack, {
      text: "",
      facts: { claim_forms: ["(?<!a)b"] },
    })).toThrow(/claim_forms.*entry 0.*lookbehind/)
  })

  it("folds entries and compiles them once like static regex patterns", () => {
    const pack = packWith([{
      name: "claim",
      directives: ["#! regex-from: claim_forms"],
      patterns: [],
    }])
    const signals = computeSignals(pack, {
      text: "I will delegate to the reviewer.",
      facts: { claim_forms: ["(?:delegu|delegat)[^.]{0,40}(?:agent|reviewer)"] },
    })
    expect(signals["form.claim"]).toBe(true)
    expect(signals["form.claim.count"]).toBe(1)
  })

  it("supports ignore-quotes, together and alone with runtime regex entries", () => {
    const claim = {
      name: "claim",
      directives: ["#! regex-from: claim_forms", "#! ignore-quotes: true", "#! alone: companion"],
      patterns: [],
    }
    const companion = { name: "companion", directives: ["#! ignore-quotes: true"], patterns: ["neutral"] }
    const pack = packWith([claim, companion])
    const both = computeSignals(pack, {
      text: 'I will verify. I will delegate to the reviewer. "I will delegate to the reviewer."',
      facts: { claim_forms: forms },
    })
    expect(both["form.claim"]).toBe(true)
    expect(both["form.claim.count"]).toBe(2)
    expect(both["form.claim.together"]).toBe(false)
    expect(both["form.claim.alone"]).toBe(true)

    const together = computeSignals(pack, {
      text: "I will verify and delegate to the reviewer.",
      facts: { claim_forms: forms },
    })
    expect(together["form.claim.together"]).toBe(true)

    const neutralized = computeSignals(pack, {
      text: "I will verify and delegate to the reviewer neutral.",
      facts: { claim_forms: forms },
    })
    expect(neutralized["form.claim.alone"]).toBe(false)

    const quotedNeutral = computeSignals(pack, {
      text: 'I will verify and delegate to the reviewer "neutral".',
      facts: { claim_forms: forms },
    })
    expect(quotedNeutral["form.claim.alone"]).toBe(true)
  })

  it("feeds structural rules like an equivalent static regex file", async () => {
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
    const pack = packWith([{
      name: "claim",
      directives: ["#! regex-from: claim_forms"],
      patterns: [],
    }], [rule, okRule])
    const seam = { canRewrite: true, canHold: true, canAnnotate: true, budgetMs: 1_000 }
    const verdict = await evaluate({
      seam,
      pack,
      projection: { text: "Je vais verifier.", facts: { claim_forms: forms } },
    })
    expect(verdict.disposition).toBe("block")

    const okVerdict = await evaluate({
      seam,
      pack,
      projection: { text: "Je vais verifier et deleguer a un relecteur.", facts: { claim_forms: forms } },
    })
    expect(okVerdict.disposition).toBe("pass")
  })

  it("contributes nothing when the fact is absent or empty", () => {
    const pack = packWith([{
      name: "claim",
      directives: ["#! regex-from: claim_forms"],
      patterns: [],
    }])
    expect(computeSignals(pack, { text: "Je vais verifier." })["form.claim"]).toBe(false)
    expect(computeSignals(pack, { text: "Je vais verifier.", facts: { claim_forms: [] } })).toEqual({
      "form.claim": false,
      "form.claim.count": 0,
      "form.claim.together": false,
      "claim_forms": 0,
    })
  })
})

describe("regex-from validation", () => {
  it("rejects static pattern lines mixed with regex-from at load time", async () => {
    const dir = await writeTree({
      "manifest.yaml": manifest,
      "patterns/mixed.txt": "#! regex-from: claim_forms\nstatic-line\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(/mixed\.txt.*regex-from pattern files must not contain pattern lines/)
  })

  it("rejects regex-from after a static regex directive at load time", async () => {
    const dir = await writeTree({
      "manifest.yaml": manifest,
      "patterns/mixed.txt": "#! regex: true\n#! regex-from: claim_forms\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(/regex-from cannot be combined/)
  })

  it("rejects a present non-array regex-from fact at load time", async () => {
    const dir = await writeTree({ "manifest.yaml": manifest, ...patternFiles })
    const loaded = await loadPack(dir, {
      text: "",
      facts: { claim_forms: "not-an-array" as unknown as string[] },
    })
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(/claim_forms.*must be an array of strings/)
  })

  it("rejects regex-from combined with require-words", async () => {
    const dir = await writeTree({
      "manifest.yaml": manifest,
      "patterns/mixed.txt": "#! regex-from: claim_forms\n#! require-words: words\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(/regex-from cannot be combined with #! require-words/)

    const pack = packWith([{
      name: "claim",
      directives: ["#! regex-from: claim_forms", "#! require-words: words"],
      patterns: [],
    }])
    expect(() => computeSignals(pack, {
      text: "",
      facts: { claim_forms: forms, words: ["reviewer"] },
    })).toThrow(/regex-from cannot be combined with #! require-words/)
  })

  it("fails closed with the fact name and entry index for an invalid runtime entry", async () => {
    const dir = await writeTree({ "manifest.yaml": manifest, ...patternFiles })
    const loaded = await loadPack(dir, { text: "", facts: { claim_forms: [forms[0]!, "(a+)+$"] } })
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) {
      expect(loaded.errors.join("\n")).toMatch(/claim_forms.*entry 1.*upper bound/)
    }
    const nonString = await loadPack(dir, {
      text: "",
      facts: { claim_forms: [forms[0]!, 7] as unknown as string[] },
    })
    expect(nonString.ok).toBe(false)
    if (!nonString.ok) {
      expect(nonString.errors.join("\n")).toMatch(/claim_forms.*entry 1.*expected a string/)
    }
  })

  it("fails closed when computeSignals sees an invalid runtime entry", () => {
    const pack = packWith([{
      name: "claim",
      directives: ["#! regex-from: claim_forms"],
      patterns: [],
    }])
    expect(() => computeSignals(pack, { text: "", facts: { claim_forms: ["(?<!a)b"] } })).toThrow(/claim_forms.*entry 0.*lookbehind/)
  })

  it("loadPack validates safe runtime entries and signals work from the loaded pack", async () => {
    const dir = await writeTree({ "manifest.yaml": manifest, ...patternFiles })
    const loaded = await loadPack(dir, { text: "", facts: { claim_forms: forms } })
    if (!loaded.ok) throw new Error(loaded.errors.join("; "))
    expect(computeSignals(loaded.pack, {
      text: "Je vais TOUT VÉRIFIER.",
      facts: { claim_forms: forms },
    })["form.claim"]).toBe(true)
  })
})

describe("regex-from projection bounds", () => {
  const directiveOnly = () => packWith([{
    name: "claim",
    directives: ["#! regex-from: claim_forms"],
    patterns: [],
  }])

  it("compiles only the projected fact entries and ignores dropped facts", () => {
    const pack = directiveOnly()
    const overLimit = Array.from({ length: LIMITS.factItems + 1 }, (_, index) =>
      index === LIMITS.factItems ? 7 : forms[0]!,
    )
    const signals = computeSignals(pack, {
      text: "I will verify.",
      facts: { claim_forms: overLimit as unknown as string[] },
    })
    expect(signals["form.claim"]).toBe(true)
    expect(signals["form.claim.count"]).toBe(1)
    expect(() => computeSignals(pack, {
      text: "",
      facts: { claim_forms: [7, ...forms] as unknown as string[] },
    })).toThrow(/claim_forms.*entry 0.*expected a string/)

    const manyFacts: Record<string, string[]> = {}
    for (let index = 0; index < LIMITS.factKeys; index++) manyFacts[`unused_${index}`] = []
    manyFacts.claim_forms = forms
    expect(computeSignals(pack, { text: "I will verify.", facts: manyFacts })["form.claim"]).toBe(false)
  })

  it("findPatternExcerpt uses the same raw facts and bounds as computeSignals", () => {
    const pack = directiveOnly()
    const overLimit = Array.from({ length: LIMITS.factItems + 1 }, (_, index) =>
      index === LIMITS.factItems ? 7 : forms[0]!,
    )
    expect(findPatternExcerpt(pack, {
      text: "I will verify.",
      facts: { claim_forms: overLimit as unknown as string[] },
    })).toBe("I will verify.")
    expect(() => findPatternExcerpt(pack, {
      text: "",
      facts: { claim_forms: [7] as unknown as string[] },
    })).toThrow(/claim_forms.*entry 0.*expected a string/)
  })

  it("rejects non-object facts by naming the fact instead of throwing a TypeError", async () => {
    const pack = directiveOnly()
    const badFacts = null as unknown as Record<string, string[]>
    expect(() => computeSignals(pack, { text: "", facts: badFacts })).toThrow(/claim_forms.*requires projection\.facts to be an object/)

    const dir = await writeTree({ "manifest.yaml": manifest, ...patternFiles })
    const loaded = await loadPack(dir, { text: "", facts: badFacts })
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) {
      expect(loaded.errors.join("\n")).toMatch(/claim_forms.*requires projection\.facts to be an object/)
    }
  })
})

describe("regex-from malformed entries", () => {
  it("tolerates a non-object projection in loadPack, computeSignals and findPatternExcerpt", async () => {
    const plain = packWith([{ name: "claim", directives: [], patterns: ["neutral"] }])
    const missing = null as unknown as Projection
    expect(computeSignals(plain, missing)["form.claim"]).toBe(false)
    expect(findPatternExcerpt(plain, missing)).toBeUndefined()

    const dir = await writeTree({ "manifest.yaml": manifest, ...patternFiles })
    const loaded = await loadPack(dir, missing)
    expect(loaded.ok).toBe(true)
  })

  it("reports a sparse fact array as an error instead of crashing", async () => {
    const dir = await writeTree({ "manifest.yaml": manifest, ...patternFiles })
    const holed = new Array<string>(2)
    holed[0] = forms[0]!
    const loaded = await loadPack(dir, { text: "", facts: { claim_forms: holed } })
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) {
      expect(loaded.errors.join("\n")).toMatch(/claim_forms.*entry 1.*expected a string/)
    }
    const pack = packWith([{
      name: "claim",
      directives: ["#! regex-from: claim_forms"],
      patterns: [],
    }])
    expect(() => computeSignals(pack, { text: "", facts: { claim_forms: holed } }))
      .toThrow(/claim_forms.*entry 1.*expected a string/)
  })
})
