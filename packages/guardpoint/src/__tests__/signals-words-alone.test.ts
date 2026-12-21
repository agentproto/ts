import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { rulesDigest } from "../digest.js"
import { evaluate } from "../evaluate.js"
import { loadPack, type RulesPack } from "../pack.js"
import { computeSignals } from "../signals.js"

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
  const dir = await mkdtemp(join(tmpdir(), "guardpoint-words-alone-"))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
  return dir
}

describe("require-words", () => {
  it("matches a sentence that shares a word with a runtime fact list", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    const signals = computeSignals(pack, {
      text: "I checked the migration and the build output.",
      facts: { tool_inputs: ["run migration", "build output"] },
    })
    expect(signals["form.toolref"]).toBe(true)
    expect(signals["form.toolref.count"]).toBe(1)
  })

  it("does not match when no word is shared", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    const signals = computeSignals(pack, {
      text: "This sentence mentions nothing relevant.",
      facts: { tool_inputs: ["run migration", "build output"] },
    })
    expect(signals["form.toolref"]).toBe(false)
    expect(signals["form.toolref.count"]).toBe(0)
  })

  it("ignores words shorter than 3 characters", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    const signals = computeSignals(pack, {
      text: "I do it to be ok.",
      facts: { tool_inputs: ["do it to"] },
    })
    expect(signals["form.toolref"]).toBe(false)
  })

  it("does not match when a fact word is only a numeric/letter prefix of a sentence word", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    expect(
      computeSignals(pack, { text: "Check api20 now.", facts: { tool_inputs: ["api2"] } })[
        "form.toolref"
      ],
    ).toBe(false)
    expect(
      computeSignals(pack, { text: "sha256sum is present.", facts: { tool_inputs: ["sha256"] } })[
        "form.toolref"
      ],
    ).toBe(false)
    expect(
      computeSignals(pack, { text: "value 12024.", facts: { tool_inputs: ["2024"] } })[
        "form.toolref"
      ],
    ).toBe(false)
    expect(
      computeSignals(pack, { text: "abc1234", facts: { tool_inputs: ["abc123"] } })["form.toolref"],
    ).toBe(false)
    expect(
      computeSignals(pack, { text: "version2", facts: { tool_inputs: ["version"] } })["form.toolref"],
    ).toBe(false)
  })

  it("matches when the whole folded word is shared, including digits", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    expect(
      computeSignals(pack, { text: "Use api2 endpoint.", facts: { tool_inputs: ["api2"] } })[
        "form.toolref"
      ],
    ).toBe(true)
  })

  it("uses folded word comparison", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    const signals = computeSignals(pack, {
      text: "La MIGRATION est prête.",
      facts: { tool_inputs: ["vérifier migration"] },
    })
    expect(signals["form.toolref"]).toBe(true)
  })

  it("treats an empty fact list as no match", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    const signals = computeSignals(pack, {
      text: "migration build output",
      facts: { tool_inputs: [] },
    })
    expect(signals["form.toolref"]).toBe(false)
    expect(signals["form.toolref.count"]).toBe(0)
  })

  it("throws a clear error when the fact is missing", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    expect(() => computeSignals(pack, { text: "migration", facts: {} })).toThrow(
      /require-words fact "tool_inputs" is missing from projection\.facts/,
    )
  })

  it("throws a clear error when the fact is not an array of strings", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    expect(() => computeSignals(pack, { text: "migration", facts: { tool_inputs: 3 } })).toThrow(
      /must be an array of strings/,
    )
  })

  it("can read attachment text when combined with source", () => {
    const pack = packWith([
      {
        name: "toolref",
        directives: ["#! source: attachments:tool-result", "#! require-words: tool_inputs"],
        patterns: [],
      },
    ])
    const signals = computeSignals(pack, {
      text: "nothing here",
      attachments: [{ kind: "tool-result", text: "migration completed" }],
      facts: { tool_inputs: ["migration"] },
    })
    expect(signals["form.toolref"]).toBe(true)
  })

  it("feeds form.<stem>, .count and .together like other pattern files", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    const signals = computeSignals(pack, {
      text: "Migration done. Build done. Nothing.",
      facts: { tool_inputs: ["migration", "build"] },
    })
    expect(signals["form.toolref"]).toBe(true)
    expect(signals["form.toolref.count"]).toBe(2)
    expect(signals["form.toolref.together"]).toBe(false)
  })

  it("is rejected at load time when the file also contains pattern lines", async () => {
    const dir = await writeTree({
      "manifest.yaml": "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/bad.txt": "#! require-words: tool_inputs\nhello\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(/must not contain pattern lines/)
  })

  it("rejects pattern lines in a hand-constructed require-words file during signal computation", () => {
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: ["hello"] },
    ])
    expect(() => computeSignals(pack, { text: "hello", facts: { tool_inputs: ["hello"] } })).toThrow(
      /must not contain pattern lines/,
    )
  })

  it("is rejected at load time on conflicting require-words directives", async () => {
    const dir = await writeTree({
      "manifest.yaml": "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/bad.txt": "#! require-words: one\n#! require-words: two\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(/conflicting require-words facts/)
  })

  it("findPatternExcerpt works for a require-words file", async () => {
    const { findPatternExcerpt } = await import("../signals.js")
    const pack = packWith([
      { name: "toolref", directives: ["#! require-words: tool_inputs"], patterns: [] },
    ])
    const excerpt = findPatternExcerpt(pack, {
      text: "Nothing relevant. The migration completed.",
      facts: { tool_inputs: ["migration"] },
    })
    expect(excerpt).toBe("The migration completed.")
  })
})

describe("alone load-time validation", () => {
  it("rejects conflicting alone directives", async () => {
    const dir = await writeTree({
      "manifest.yaml": "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/a.txt": "hello\n",
      "patterns/b.txt": "world\n",
      "patterns/open.txt": "#! alone: a\n#! alone: b\nwhy\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(/conflicting alone companions/)
  })

  it("rejects a companion with mismatched source settings at load time", async () => {
    const dir = await writeTree({
      "manifest.yaml": "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/answer.txt": "#! source: attachments:tool-result\nbecause\n",
      "patterns/open.txt": "#! alone: answer\nwhy\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok)
      expect(loaded.errors.join("\n")).toMatch(/must use the same source and ignore-quotes settings/)
  })

  it("reports duplicate pattern stems with the real relative path", async () => {
    const dir = await writeTree({
      "manifest.yaml": "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/a/open.txt": "hello\n",
      "patterns/b/open.txt": "world\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) {
      expect(loaded.errors.join("\n")).toMatch(/patterns\/b\/open\.txt: duplicate pattern file name "open"/)
      expect(loaded.errors.join("\n")).toMatch(/also defined in patterns\/a\/open\.txt/)
    }
  })

  it("rejects a companion with mismatched ignore-quotes settings at load time", async () => {
    const dir = await writeTree({
      "manifest.yaml": "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/answer.txt": "#! ignore-quotes: true\nbecause\n",
      "patterns/open.txt": "#! alone: answer\nwhy\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok)
      expect(loaded.errors.join("\n")).toMatch(/must use the same source and ignore-quotes settings/)
  })


})

describe("alone", () => {
  it("is true when a sentence matches the file and no pattern of the companion", () => {
    const pack = packWith([
      { name: "question", patterns: ["how", "what", "why"] },
      { name: "answer", patterns: ["because", "therefore"] },
      { name: "open", directives: ["#! alone: answer"], patterns: ["how", "what", "why"] },
    ])
    const signals = computeSignals(pack, {
      text: "What is the status? It works because the cache is warm.",
    })
    expect(signals["form.open"]).toBe(true)
    expect(signals["form.open.alone"]).toBe(true)
  })

  it("is false when every matching sentence also matches the companion", () => {
    const pack = packWith([
      { name: "answer", patterns: ["because"] },
      { name: "open", directives: ["#! alone: answer"], patterns: ["why"] },
    ])
    const signals = computeSignals(pack, {
      text: "Why is it failing because the cache is cold.",
    })
    expect(signals["form.open"]).toBe(true)
    expect(signals["form.open.alone"]).toBe(false)
  })

  it("is false when the file does not match at all", () => {
    const pack = packWith([
      { name: "answer", patterns: ["because"] },
      { name: "open", directives: ["#! alone: answer"], patterns: ["why"] },
    ])
    const signals = computeSignals(pack, { text: "No question here." })
    expect(signals["form.open"]).toBe(false)
    expect(signals["form.open.alone"]).toBe(false)
  })

  it("works with a regex companion and a literal file", () => {
    const pack = packWith([
      { name: "negated", directives: ["#! regex: true"], patterns: ["not\\s+verify"] },
      { name: "verify", directives: ["#! alone: negated"], patterns: ["verify"] },
    ])
    const plain = computeSignals(pack, { text: "I will verify it." })
    expect(plain["form.verify.alone"]).toBe(true)
    const neg = computeSignals(pack, { text: "I will not verify it." })
    expect(neg["form.verify.alone"]).toBe(false)
  })

  it("throws a clear error when the companion does not exist at compute time", () => {
    const pack = packWith([
      { name: "open", directives: ["#! alone: missing"], patterns: ["why"] },
    ])
    expect(() => computeSignals(pack, { text: "why" })).toThrow(
      /alone companion "missing" does not exist/,
    )
  })

  it("is rejected at load time when the companion does not exist", async () => {
    const dir = await writeTree({
      "manifest.yaml": "id: p\nversion: 1.0.0\nrules: []\npatterns: ./patterns\n",
      "patterns/open.txt": "#! alone: missing\nwhy\n",
    })
    const loaded = await loadPack(dir)
    expect(loaded.ok).toBe(false)
    if (!loaded.ok) expect(loaded.errors.join("\n")).toMatch(/alone companion "missing" does not exist/)
  })

  it("can be used by a structural rule to block only the alone case", async () => {
    const pack = packWith(
      [
        { name: "answer", patterns: ["because"] },
        { name: "open", directives: ["#! alone: answer"], patterns: ["why"] },
      ],
      [
        {
          path: "rules/open.yaml",
          id: "open-question",
          version: "1.0.0",
          family: "structural",
          when: { field: "form.open.alone", eq: true },
          dispositions: ["block"],
        },
      ],
    )
    const seam = { canRewrite: true, canHold: true, canAnnotate: true, budgetMs: 1000 }
    const blocked = await evaluate({ seam, pack, projection: { text: "Why did it fail?" } })
    expect(blocked.disposition).toBe("block")
    expect(blocked.ruleId).toBe("open-question")

    const answered = await evaluate({
      seam,
      pack,
      projection: { text: "Why is it failing because the cache was cold." },
    })
    expect(answered.disposition).not.toBe("block")
  })
})

describe("backward compatibility (require-words/alone)", () => {
  it("keeps the digest and signals of a pack without the new directives", async () => {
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
    const signals = computeSignals(loaded.pack, { text: "please delegate this" })
    expect(signals).toEqual({
      "form.quote": true,
      "form.quote.count": 1,
      "form.quote.together": false,
    })
  })
})
