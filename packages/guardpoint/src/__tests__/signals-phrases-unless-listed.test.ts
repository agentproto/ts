import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { main } from "../cli.js"
import { rulesDigest } from "../digest.js"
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
  const dir = await mkdtemp(join(tmpdir(), "guardpoint-phrases-unlisted-"))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
  return dir
}

const manifest = "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n"

describe("#! require-phrases: <fact>", () => {
  const phrases = ["run migration", "build output"]
  const file = { name: "toolref", directives: ["#! require-phrases: tool_inputs"], patterns: [] }
  const pack = packWith([file])

  it("matches a contiguous word sequence, not a single shared word", () => {
    const facts = { tool_inputs: phrases }
    expect(computeSignals(pack, { text: "The migration finished.", facts })["form.toolref"]).toBe(false)
    expect(computeSignals(pack, { text: "Run the migration.", facts })["form.toolref"]).toBe(false)
    expect(computeSignals(pack, { text: "migration run completed.", facts })["form.toolref"]).toBe(false)
    const matched = computeSignals(pack, { text: "Please run migration now.", facts })
    expect(matched["form.toolref"]).toBe(true)
    expect(matched["form.toolref.count"]).toBe(1)
    expect(computeSignals(pack, { text: "Please build output now.", facts })["form.toolref"]).toBe(true)
  })

  it("folds sentence and fact words before comparing sequences", () => {
    const signals = computeSignals(pack, {
      text: "Je vais RUN la MIGRATION.",
      facts: { tool_inputs: ["vais run migration"] },
    })
    expect(signals["form.toolref"]).toBe(false)
    expect(
      computeSignals(pack, {
        text: "Je vais RUN MIGRATION.",
        facts: { tool_inputs: ["VAIS run MIGRATION"] },
      })["form.toolref"],
    ).toBe(true)
  })

  it("ignores fact elements shorter than three characters after folding and an empty list", () => {
    const short = computeSignals(pack, { text: "ok go", facts: { tool_inputs: ["ok", " go "] } })
    expect(short["form.toolref"]).toBe(false)
    expect(short["form.toolref.count"]).toBe(0)
    const empty = computeSignals(pack, { text: "run migration", facts: { tool_inputs: [] } })
    expect(empty["form.toolref"]).toBe(false)
    expect(empty["form.toolref.count"]).toBe(0)
  })

  it("feeds form.<stem>, .count and .together without ever setting together", () => {
    const signals = computeSignals(pack, {
      text: "Run migration. Build output. Nothing.",
      facts: { tool_inputs: phrases },
    })
    expect(signals).toMatchObject({
      "form.toolref": true,
      "form.toolref.count": 2,
      "form.toolref.together": false,
      tool_inputs: 2,
    })
  })

  it("composes with ignore-quotes and alone like require-words", () => {
    const withQuotes = packWith([
      {
        name: "toolref",
        directives: ["#! require-phrases: tool_inputs", "#! ignore-quotes: true"],
        patterns: [],
      },
    ])
    const facts = { tool_inputs: phrases }
    const text = 'Please run migration. "run migration" was quoted.'
    expect(computeSignals(withQuotes, { text, facts })["form.toolref.count"]).toBe(1)
    expect(computeSignals(packWith([file]), { text, facts })["form.toolref.count"]).toBe(2)

    const companion = { name: "answer", directives: ["#! ignore-quotes: true"], patterns: ["because"] }
    const withAlone = packWith([
      {
        name: "toolref",
        directives: [
          "#! require-phrases: tool_inputs",
          "#! ignore-quotes: true",
          "#! alone: answer",
        ],
        patterns: [],
      },
      companion,
    ])
    const alone = computeSignals(withAlone, {
      text: "Please run migration. It worked because the cache was warm.",
      facts,
    })
    expect(alone["form.toolref.alone"]).toBe(true)
    expect(alone["form.toolref.together"]).toBe(false)

    const answered = computeSignals(withAlone, {
      text: "Please run migration because the cache was warm.",
      facts,
    })
    expect(answered["form.toolref.alone"]).toBe(false)
    expect(answered["form.toolref.together"]).toBe(false)
  })

  it("contributes to structural rules and findPatternExcerpt", async () => {
    const rule = {
      path: "rules/toolref.yaml",
      id: "toolref-without-handover",
      version: "1.0.0",
      family: "structural" as const,
      when: { field: "form.toolref", eq: true },
      dispositions: ["block" as const],
    }
    const ruled = packWith([file], [rule])
    const verdict = await evaluate({
      seam: { canRewrite: true, canHold: true, canAnnotate: true, budgetMs: 1_000 },
      pack: ruled,
      projection: { text: "Please run migration.", facts: { tool_inputs: phrases } },
    })
    expect(verdict.disposition).toBe("block")
    expect(verdict.ruleId).toBe("toolref-without-handover")
    expect(findPatternExcerpt(ruled, {
      text: "Nothing. Please run migration.",
      facts: { tool_inputs: phrases },
    })).toBe("Please run migration.")
  })

  it("fails closed with the fact name when the fact is missing or not an array", () => {
    expect(() => computeSignals(pack, { text: "run migration", facts: {} })).toThrow(
      /require-phrases fact "tool_inputs" is missing from projection\.facts/,
    )
    expect(() => computeSignals(pack, { text: "run migration", facts: { tool_inputs: 3 } })).toThrow(
      /require-phrases fact "tool_inputs" must be an array of strings/,
    )
  })

  it("validates the fact at load when supplied and ignores its absence", async () => {
    const dir = await writeTree({
      "manifest.yaml": manifest,
      "patterns/toolref.txt": "#! require-phrases: tool_inputs\n",
    })
    expect((await loadPack(dir)).ok).toBe(true)
    expect((await loadPack(dir, { text: "", facts: { tool_inputs: [] } })).ok).toBe(true)

    const badType = await loadPack(dir, { text: "", facts: { tool_inputs: 3 as unknown as string[] } })
    expect(badType.ok).toBe(false)
    if (!badType.ok) expect(badType.errors.join("\n")).toMatch(/tool_inputs.*must be an array of strings/)

    const sparse = new Array<string>(2)
    sparse[0] = "run migration"
    const sparseLoad = await loadPack(dir, { text: "", facts: { tool_inputs: sparse } })
    expect(sparseLoad.ok).toBe(false)
    if (!sparseLoad.ok) expect(sparseLoad.errors.join("\n")).toMatch(/tool_inputs.*entry 1.*expected a string/)

    const overLimit = Array.from({ length: LIMITS.factItems + 1 }, (_, index) =>
      index === LIMITS.factItems - 1 ? 7 : phrases[0]!,
    )
    const bounded = await loadPack(dir, {
      text: "",
      facts: { tool_inputs: overLimit as unknown as string[] },
    })
    expect(bounded.ok).toBe(false)
    if (!bounded.ok) expect(bounded.errors.join("\n")).toMatch(/tool_inputs.*entry 511.*expected a string/)

    const nonObject = await loadPack(dir, { text: "", facts: null as unknown as Record<string, string[]> })
    expect(nonObject.ok).toBe(false)
    if (!nonObject.ok) expect(nonObject.errors.join("\n")).toMatch(/tool_inputs.*requires projection\.facts to be an object/)
  })

  it("rejects pattern lines and conflicting or incompatible directives at load and compute time", async () => {
    const cases: Array<{
      name: string
      directives: string[]
      patterns: string[]
      facts: Record<string, string[]>
      expected: RegExp
    }> = [
      {
        name: "pattern lines",
        directives: ["#! require-phrases: tool_inputs"],
        patterns: ["hello"],
        facts: { tool_inputs: ["hello"] },
        expected: /require-phrases pattern files must not contain pattern lines/,
      },
      {
        name: "two different facts",
        directives: ["#! require-phrases: one", "#! require-phrases: two"],
        patterns: [],
        facts: { one: ["one"], two: ["two"] },
        expected: /conflicting require-phrases facts "one" and "two"/,
      },
      {
        name: "regex-from",
        directives: ["#! require-phrases: phrases", "#! regex-from: forms"],
        patterns: [],
        facts: { phrases: ["run migration"], forms: ["migration"] },
        expected: /cannot be combined with #! (?:regex-from|require-phrases)/,
      },
      {
        name: "unless-listed",
        directives: ["#! require-phrases: phrases", "#! unless-listed: known"],
        patterns: ["migration"],
        facts: { phrases: ["run migration"], known: [] },
        expected: /unless-listed cannot be combined with #! require-words, #! regex-from or #! require-phrases/,
      },
    ]

    for (const entry of cases) {
      const dir = await writeTree({
        "manifest.yaml": manifest,
        "patterns/bad.txt": [...entry.directives, ...entry.patterns].join("\n") + "\n",
      })
      const loaded = await loadPack(dir, { text: "", facts: { ...entry.facts } })
      expect(loaded.ok, entry.name).toBe(false)
      if (!loaded.ok) expect(loaded.errors.join("\n"), entry.name).toMatch(entry.expected)

      expect(() => computeSignals(packWith([{
        name: "toolref",
        directives: [...entry.directives],
        patterns: [...entry.patterns],
      }]), { text: "hello migration", facts: { ...entry.facts } }), entry.name).toThrow(entry.expected)
    }
  })

  it("applies the raw string-array guards: sparse arrays, non-object facts and projection bounds", () => {
    const sparse = new Array<string>(2)
    sparse[0] = "run migration"
    expect(() => computeSignals(pack, { text: "", facts: { tool_inputs: sparse } })).toThrow(
      /tool_inputs.*entry 1.*expected a string/,
    )
    expect(() => computeSignals(pack, {
      text: "",
      facts: null as unknown as Record<string, string[]>,
    })).toThrow(/tool_inputs.*requires projection\.facts to be an object/)
    const overLimit = Array.from({ length: LIMITS.factItems + 1 }, (_, index) =>
      index === LIMITS.factItems - 1 ? 7 : phrases[0]!,
    )
    expect(() => computeSignals(pack, {
      text: "",
      facts: { tool_inputs: overLimit as unknown as string[] },
    })).toThrow(/tool_inputs.*entry 511.*expected a string/)

    const manyFacts: Record<string, string[]> = {}
    for (let index = 0; index < LIMITS.factKeys; index++) manyFacts[`unused_${index}`] = []
    manyFacts.tool_inputs = phrases
    expect(() => computeSignals(pack, { text: "run migration", facts: manyFacts })).toThrow(
      /tool_inputs.*is missing from projection\.facts/,
    )
  })
})

describe("#! unless-listed: <fact>", () => {
  const staticFile = { name: "claims", directives: ["#! unless-listed: known"], patterns: ["migration", "build"] }
  const staticPack = packWith([staticFile])

  it("is false when every occurrence is listed and true when one is not", () => {
    const covered = computeSignals(staticPack, {
      text: "run migration and build",
      facts: { known: ["run migration and build"] },
    })
    expect(covered["form.claims"]).toBe(true)
    expect(covered["form.claims.count"]).toBe(1)
    expect(covered["form.claims.together"]).toBe(true)
    expect(covered["form.claims.unlisted"]).toBe(false)

    const uncovered = computeSignals(staticPack, {
      text: "run migration and build",
      facts: { known: ["run migration"] },
    })
    expect(uncovered["form.claims.unlisted"]).toBe(true)
    expect(uncovered["form.claims"]).toBe(true)
    expect(uncovered["form.claims.count"]).toBe(1)
    expect(uncovered["form.claims.together"]).toBe(true)
    expect(uncovered["known"]).toBe(1)
  })

  it("counts an occurrence covered when it equals an entry or is contained in one", () => {
    const equal = computeSignals(staticPack, {
      text: "migration",
      facts: { known: ["migration"] },
    })
    expect(equal["form.claims.unlisted"]).toBe(false)
    const substring = computeSignals(staticPack, {
      text: "MIGRATION",
      facts: { known: ["run migrations"] },
    })
    expect(substring["form.claims.unlisted"]).toBe(false)
    const noCoverage = computeSignals(staticPack, {
      text: "migration",
      facts: { known: ["build x"] },
    })
    expect(noCoverage["form.claims.unlisted"]).toBe(true)
  })

  it("treats an empty list as no coverage, and no matches as no unlisted occurrence", () => {
    const empty = computeSignals(staticPack, { text: "migration", facts: { known: [] } })
    expect(empty["form.claims.unlisted"]).toBe(true)
    expect(empty["known"]).toBe(0)
    const silent = computeSignals(staticPack, { text: "nothing", facts: { known: [] } })
    expect(silent["form.claims.unlisted"]).toBe(false)
  })

  it("works with regex patterns and keeps the usual derived signals, including alone", () => {
    const pack = packWith([
      {
        name: "claims",
        directives: ["#! regex: true", "#! unless-listed: known", "#! alone: answer"],
        patterns: ["error", "fatal"],
      },
      { name: "answer", directives: [], patterns: ["neutral"] },
    ])
    const covered = computeSignals(pack, {
      text: "fatal error",
      facts: { known: ["fatal error"] },
    })
    expect(covered["form.claims"]).toBe(true)
    expect(covered["form.claims.count"]).toBe(1)
    expect(covered["form.claims.together"]).toBe(true)
    expect(covered["form.claims.alone"]).toBe(true)
    expect(covered["form.claims.unlisted"]).toBe(false)

    const partial = computeSignals(pack, {
      text: "fatal error neutral",
      facts: { known: ["fatal"] },
    })
    expect(partial["form.claims.unlisted"]).toBe(true)
    expect(partial["form.claims.alone"]).toBe(false)
  })

  it("applies ignore-quotes and attachment sources like other pattern files", () => {
    const pack = packWith([{
      name: "claims",
      directives: [
        "#! unless-listed: known",
        "#! ignore-quotes: true",
        "#! source: attachments:tool-result",
      ],
      patterns: ["migration"],
    }])
    const silentlyQuoted = computeSignals(pack, {
      text: "",
      attachments: [{ kind: "tool-result", text: '"migration"' }],
      facts: { known: [] },
    })
    expect(silentlyQuoted["form.claims.unlisted"]).toBe(false)
    const listed = computeSignals(pack, {
      text: "",
      attachments: [{ kind: "tool-result", text: "run migration" }],
      facts: { known: ["run migration"] },
    })
    expect(listed["form.claims.unlisted"]).toBe(false)
  })

  it("loads without the fact and fails closed only at evaluation", async () => {
    const dir = await writeTree({ "manifest.yaml": manifest, "patterns/claims.txt": "migration\n#! unless-listed: known\n" })
    const misplaced = await loadPack(dir)
    expect(misplaced.ok).toBe(false)
    if (!misplaced.ok) expect(misplaced.errors.join("\n")).toMatch(/must appear before the first pattern/)

    const withoutFact = await writeTree({ "manifest.yaml": manifest, "patterns/claims.txt": "#! unless-listed: known\nmigration\n" })
    const loaded = await loadPack(withoutFact)
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.pack.patterns[0]?.directives).toContain("#! unless-listed: known")
      await expect(evaluate({
        seam: { canRewrite: true, canHold: true, canAnnotate: true, budgetMs: 1_000 },
        pack: loaded.pack,
        projection: { text: "migration" },
      })).rejects.toThrow(/unless-listed fact "known" is missing from projection\.facts/)
    }
    expect(() => computeSignals(staticPack, { text: "migration" })).toThrow(
      /unless-listed fact "known" is missing from projection\.facts/,
    )
  })

  it("rejects non-array, sparse and non-object facts while naming the fact", async () => {
    const dir = await writeTree({ "manifest.yaml": manifest, "patterns/claims.txt": "#! unless-listed: known\nmigration\n" })
    const badType = await loadPack(dir, { text: "", facts: { known: "migration" as unknown as string[] } })
    expect(badType.ok).toBe(false)
    if (!badType.ok) expect(badType.errors.join("\n")).toMatch(/known.*must be an array of strings/)

    const sparse = new Array<string>(2)
    sparse[0] = "migration"
    const sparseLoad = await loadPack(dir, { text: "", facts: { known: sparse } })
    expect(sparseLoad.ok).toBe(false)
    if (!sparseLoad.ok) expect(sparseLoad.errors.join("\n")).toMatch(/known.*entry 1.*expected a string/)
    expect(() => computeSignals(staticPack, { text: "", facts: { known: sparse } })).toThrow(
      /known.*entry 1.*expected a string/,
    )

    expect(() => computeSignals(staticPack, {
      text: "",
      facts: null as unknown as Record<string, string[]>,
    })).toThrow(/known.*requires projection\.facts to be an object/)
  })

  it("rejects files without patterns and combinations with other fact directives", async () => {
    const noPatterns = await writeTree({
      "manifest.yaml": manifest,
      "patterns/claims.txt": "#! unless-listed: known\n",
    })
    const loadedNoPatterns = await loadPack(noPatterns, { text: "", facts: { known: [] } })
    expect(loadedNoPatterns.ok).toBe(false)
    if (!loadedNoPatterns.ok) {
      expect(loadedNoPatterns.errors.join("\n")).toMatch(/unless-listed pattern files must contain pattern lines/)
    }

    for (const [directive, expected] of [
      ["#! require-words: words", /cannot be combined with/],
      ["#! regex-from: forms", /cannot be combined with/],
      ["#! require-phrases: phrases", /cannot be combined with/],
    ] as const) {
      const dir = await writeTree({
        "manifest.yaml": manifest,
        "patterns/claims.txt": `#! unless-listed: known\n${directive}\nmigration\n`,
      })
      const loaded = await loadPack(dir, {
        text: "",
        facts: { known: [], words: [], phrases: [], forms: [] },
      })
      expect(loaded.ok).toBe(false)
      if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(expected)
      expect(() => computeSignals(packWith([{
        name: "claims",
        directives: ["#! unless-listed: known", directive],
        patterns: ["migration"],
      }]), { text: "migration", facts: { known: [], words: [], phrases: [], forms: [] } })).toThrow(expected)
    }
  })

  it("rejects conflicting unless-listed facts", () => {
    expect(() => computeSignals(packWith([{
      name: "claims",
      directives: ["#! unless-listed: one", "#! unless-listed: two"],
      patterns: ["migration"],
    }]), { text: "migration", facts: { one: [], two: [] } })).toThrow(/conflicting unless-listed facts "one" and "two"/)
  })

  it("loads through guardpoint replay with facts supplied per case", async () => {
    const dir = await writeTree({
      "manifest.yaml": [
        "id: p",
        "version: 1.0.0",
        "rules:",
        "  - ./rules/claims.yaml",
        "patterns: ./patterns",
        "cases: ./cases",
        "maxFpRateUpper95: 1",
        "",
      ].join("\n"),
      "rules/claims.yaml": [
        "id: claims-unlisted",
        "version: 1.0.0",
        "family: structural",
        "when:",
        "  field: form.claims.unlisted",
        "  eq: true",
        "dispositions:",
        "  - block",
        "",
      ].join("\n"),
      "patterns/claims.txt": "#! unless-listed: known\nmigration\n",
      "cases/covered.yaml": [
        "id: covered",
        "projection:",
        "  text: run migration",
        "  facts:",
        "    known:",
        "      - run migration",
        "expected:",
        "  claims-unlisted: pass",
        "origin: test",
        "",
      ].join("\n"),
      "cases/unlisted.yaml": [
        "id: unlisted",
        "projection:",
        "  text: run migration",
        "  facts:",
        "    known: []",
        "expected:",
        "  claims-unlisted: fire",
        "origin: test",
        "",
      ].join("\n"),
    })
    expect((await loadPack(dir)).ok).toBe(true)

    const out: string[] = []
    const err: string[] = []
    const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) }
    const code = await main(["replay", dir, "--json"], io)

    expect(err).toEqual([])
    expect(code).toBe(0)
    const report = JSON.parse(out.join("\n"))
    expect(report.gates.ok).toBe(true)
    expect(report.perRule["claims-unlisted"]).toMatchObject({ tp: 1, tn: 1, fp: 0, fn: 0 })
  })
})

describe("packs without the new directives", () => {
  it("keep the same signals, digest and verdict", async () => {
    const files = {
      "manifest.yaml": "id: legacy\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/quote.txt": "#! ignore-quotes: true\ndelegate\n",
    }
    const dir = await writeTree(files)
    const loaded = await loadPack(dir)
    if (!loaded.ok) throw new Error(loaded.errors.join("; "))
    const signals = computeSignals(loaded.pack, { text: 'please delegate this and "delegate that"' })
    expect(signals).toEqual({
      "form.quote": true,
      "form.quote.count": 1,
      "form.quote.together": false,
    })
    const verdict = await evaluate({
      seam: { canRewrite: true, canHold: true, canAnnotate: true, budgetMs: 1_000 },
      pack: loaded.pack,
      projection: { text: "please delegate this" },
    })
    expect(verdict.disposition).toBe("hold")
    const expected = rulesDigest(
      Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text, "utf8") })),
    )
    expect(loaded.digest).toBe(expected)
  })

  it("tolerates a non-object projection with no new directive", () => {
    const plain = packWith([{ name: "neutral", patterns: ["hello"] }])
    const missing = null as unknown as Projection
    expect(computeSignals(plain, missing)["form.neutral"]).toBe(false)
    expect(findPatternExcerpt(plain, missing)).toBeUndefined()
  })
})
