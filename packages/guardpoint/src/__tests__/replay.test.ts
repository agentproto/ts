import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import type { DecisionWhen } from "@agentproto/decision"
import { isDirectInvocation, main } from "../cli.js"
import { loadCorpus, type CorpusCase } from "../corpus.js"
import type { LoadedRule, RulesPack } from "../pack.js"
import { evaluate } from "../evaluate.js"
import { replay } from "../replay.js"

function makeRule(
  rule: Pick<LoadedRule, "id" | "family"> & Partial<LoadedRule>,
): LoadedRule {
  return { path: `rules/${rule.id}.yaml`, version: "1.0.0", ...rule }
}

function makePack(
  rules: LoadedRule[],
  opts: {
    modes?: RulesPack["manifest"]["modes"]
    maxFpRateUpper95?: number
    patterns?: RulesPack["patterns"]
  } = {},
): RulesPack {
  return {
    manifest: {
      id: "test-pack",
      version: "1.0.0",
      rules: rules.map(rule => rule.path),
      ...(opts.modes !== undefined ? { modes: opts.modes } : {}),
      ...(opts.maxFpRateUpper95 !== undefined
        ? { maxFpRateUpper95: opts.maxFpRateUpper95 }
        : {}),
    },
    rules,
    patterns: opts.patterns ?? [],
    cases: [],
  }
}

function flagRule(eq: boolean): LoadedRule {
  return makeRule({
    id: "block-flag",
    family: "structural",
    when: { field: "flag", eq } satisfies DecisionWhen,
    dispositions: ["block"],
  })
}

function corpusCase(
  id: string,
  flag: boolean,
  expected: CorpusCase["expected"],
  extra: Partial<CorpusCase> = {},
): CorpusCase {
  return {
    id,
    projection: { text: "A replay case.", facts: { flag } },
    expected,
    origin: "test",
    ...extra,
  }
}

describe("replay gates", () => {
  it("refuses a lifted block that is not marked intended, and accepts it once marked", async () => {
    const before = makePack([flagRule(true)])
    const after = makePack([flagRule(false)])
    const corpus = [corpusCase("flag-on", true, { "block-flag": "fire" })]

    const refused = await replay(after, before, corpus)
    expect(refused.diffs).toEqual([
      { caseId: "flag-on", ruleId: "block-flag", before: "fire", after: "pass" },
    ])
    expect(refused.perRule["block-flag"]).toMatchObject({ fn: 1, liftedBlocks: 1 })
    expect(refused.gates.ok).toBe(false)
    expect(refused.gates.failures.some(failure => failure.includes("lifted block"))).toBe(true)

    const accepted = await replay(after, before, [{ ...corpus[0]!, change: "intended" }])
    expect(accepted.gates.ok).toBe(true)
    expect(accepted.gates.failures).toEqual([])
  })

  it("refuses a new block on a case that expects the rule to pass", async () => {
    const before = makePack([flagRule(false)])
    const after = makePack([flagRule(true)])
    const corpus = [corpusCase("flag-on", true, { "block-flag": "pass" })]

    const refused = await replay(after, before, corpus, { maxFpRateUpper95: 1 })
    expect(refused.perRule["block-flag"]).toMatchObject({ fp: 1, newBlocks: 1 })
    expect(refused.gates.ok).toBe(false)
    expect(refused.gates.failures.some(failure => failure.includes("new block"))).toBe(true)

    const accepted = await replay(
      after,
      before,
      [{ ...corpus[0]!, expected: { "block-flag": "fire" } }],
      { maxFpRateUpper95: 1 },
    )
    expect(accepted.gates.ok).toBe(true)
  })

  it("refuses a false-positive upper bound above the ceiling, and accepts a relaxed ceiling", async () => {
    const pack = makePack([flagRule(true)])
    const corpus = [corpusCase("flag-on", true, { "block-flag": "pass" })]

    const refused = await replay(pack, undefined, corpus)
    expect(refused.perRule["block-flag"]!.fpRateUpper95).toBeGreaterThan(0.1)
    expect(refused.gates.ok).toBe(false)
    expect(refused.gates.failures.some(failure => failure.includes("fp rate"))).toBe(true)

    const accepted = await replay(pack, undefined, corpus, { maxFpRateUpper95: 1 })
    expect(accepted.gates.ok).toBe(true)
  })

  it("reads the false-positive ceiling from the new pack's manifest when no option is given", async () => {
    const pack = makePack([flagRule(true)], { maxFpRateUpper95: 1 })
    const corpus = [corpusCase("flag-on", true, { "block-flag": "pass" })]

    const relaxed = await replay(pack, undefined, corpus)
    expect(relaxed.perRule["block-flag"]!.fpRateUpper95).toBeGreaterThan(0.1)
    expect(relaxed.gates.ok).toBe(true)

    const strict = makePack([flagRule(true)], { maxFpRateUpper95: 0.1 })
    const refused = await replay(strict, undefined, corpus)
    expect(refused.gates.ok).toBe(false)
    expect(refused.gates.failures.some(failure => failure.includes("fp rate"))).toBe(true)
  })

  it("lets the explicit option override the manifest value", async () => {
    const relaxed = makePack([flagRule(true)], { maxFpRateUpper95: 1 })
    const strict = makePack([flagRule(true)], { maxFpRateUpper95: 0.1 })
    const corpus = [corpusCase("flag-on", true, { "block-flag": "pass" })]

    const refused = await replay(relaxed, undefined, corpus, { maxFpRateUpper95: 0 })
    expect(refused.gates.ok).toBe(false)

    const accepted = await replay(strict, undefined, corpus, { maxFpRateUpper95: 1 })
    expect(accepted.gates.ok).toBe(true)
  })
})

describe("replay counts", () => {
  it("gives zero diffs, new blocks and lifted blocks when the pack is its own baseline", async () => {
    const pack = makePack([flagRule(true)])
    const corpus = [
      corpusCase("flag-on", true, { "block-flag": "fire" }),
      corpusCase("flag-off", false, { "block-flag": "pass" }),
    ]

    const report = await replay(pack, pack, corpus, { maxFpRateUpper95: 1 })
    expect(report.diffs).toEqual([])
    expect(report.perRule["block-flag"]).toMatchObject({
      tp: 1,
      fp: 0,
      tn: 1,
      fn: 0,
      newBlocks: 0,
      liftedBlocks: 0,
    })
    expect(report.gates.ok).toBe(true)
  })

  it("counts a wrong fire as fp and the correct pass as tn", async () => {
    const pack = makePack([flagRule(true)])
    const corpus = [
      corpusCase("wrong", true, { "block-flag": "pass" }),
      corpusCase("right", false, { "block-flag": "pass" }),
    ]

    const report = await replay(pack, undefined, corpus, { maxFpRateUpper95: 1 })
    expect(report.perRule["block-flag"]).toMatchObject({ tp: 0, fp: 1, tn: 1, fn: 0 })
  })

  it("measures a shadow rule as fire but never counts it as a new block", async () => {
    const before = makePack([flagRule(false)])
    const after = makePack([flagRule(true)], { modes: { "block-flag": "shadow" } })
    const corpus = [corpusCase("flag-on", true, { "block-flag": "fire" })]

    const report = await replay(after, before, corpus)
    expect(report.perRule["block-flag"]).toMatchObject({ tp: 1, newBlocks: 0 })
    expect(report.diffs).toEqual([])
    expect(report.gates.ok).toBe(true)
  })

  it("refuses demoting or switching off an enforced rule that an expected case relies on", async () => {
    const before = makePack([flagRule(true)])
    const corpus = [corpusCase("flag-on", true, { "block-flag": "fire" })]
    for (const mode of ["shadow", "warn", "off"] as const) {
      const after = makePack([flagRule(true)], { modes: { "block-flag": mode } })
      const report = await replay(after, before, corpus)
      expect(report.perRule["block-flag"]?.liftedBlocks).toBe(1)
      expect(report.gates.ok).toBe(false)
    }
  })

  it("reports escalating a warn rule to enforce as a new block", async () => {
    const before = makePack([flagRule(true)], { modes: { "block-flag": "warn" } })
    const after = makePack([flagRule(true)])
    const corpus = [corpusCase("flag-on", true, { "block-flag": "pass" })]
    const report = await replay(after, before, corpus, { maxFpRateUpper95: 1 })
    expect(report.perRule["block-flag"]).toMatchObject({ newBlocks: 1 })
    expect(report.gates.ok).toBe(false)
  })

  it("compares a rule the case does not list, so omission cannot bypass the gates", async () => {
    const before = makePack([flagRule(true)])
    const after = makePack([flagRule(false)])
    const corpus = [corpusCase("flag-on", true, {})]
    const report = await replay(after, before, corpus)
    expect(report.diffs).toEqual([
      { caseId: "flag-on", ruleId: "block-flag", before: "fire", after: "pass" },
    ])
    expect(report.perRule["block-flag"]).toMatchObject({ liftedBlocks: 1, tp: 0, fn: 0 })
    expect(report.gates.ok).toBe(false)
  })

  it("does not count an outcome ok rule as firing", async () => {
    const okRule = makeRule({
      id: "allow-flag",
      family: "structural",
      when: { field: "flag", eq: true } satisfies DecisionWhen,
      outcome: "ok",
    })
    const corpus = [corpusCase("flag-on", true, { "allow-flag": "pass" })]
    const report = await replay(makePack([okRule]), undefined, corpus)
    expect(report.perRule["allow-flag"]).toMatchObject({ fp: 0, tn: 1 })
  })

  it("applies outcome ok to a semantic rule the same way in evaluate and replay", async () => {
    const rule = makeRule({
      id: "allow-hit",
      family: "semantic",
      outcome: "ok",
      fires: { min: 1, signals: ["form.hit"] },
      dispositions: ["block"],
    })
    const pack = makePack([rule], { patterns: [{ name: "hit", patterns: ["hit"] }] })
    const projection = { text: "this is a hit" }
    const verdict = await evaluate({
      seam: { canRewrite: true, canHold: true, canAnnotate: true, budgetMs: 3_000 },
      pack,
      projection,
    })
    expect(verdict.disposition).toBe("pass")
    expect(verdict.matches).toEqual([{ ruleId: "allow-hit", mode: "enforce", would: "pass" }])

    const report = await replay(
      pack,
      undefined,
      [{ id: "hit", projection, expected: { "allow-hit": "pass" }, origin: "test" }],
      { maxFpRateUpper95: 1 },
    )
    expect(report.perRule["allow-hit"]).toMatchObject({ fp: 0, tn: 1, tp: 0, fn: 0 })
    expect(report.gates.ok).toBe(true)
  })

  it("sees every matching rule, not only the deciding one", async () => {
    const second = makeRule({
      id: "block-flag-too",
      family: "structural",
      when: { field: "flag", eq: true } satisfies DecisionWhen,
      dispositions: ["block"],
    })
    const corpus = [corpusCase("flag-on", true, { "block-flag": "fire", "block-flag-too": "fire" })]
    const report = await replay(makePack([flagRule(true), second]), undefined, corpus)
    expect(report.perRule["block-flag-too"]).toMatchObject({ tp: 1, fn: 0 })
    expect(report.gates.ok).toBe(true)
  })

  it("fails an unknown expected rule, a missed fire and an empty corpus", async () => {
    const pack = makePack([flagRule(true)])
    const unknown = await replay(pack, undefined, [corpusCase("a", true, { nope: "fire" })])
    expect(unknown.gates.failures.some(f => f.includes("unknown rule"))).toBe(true)
    const missed = await replay(pack, undefined, [corpusCase("b", false, { "block-flag": "fire" })])
    expect(missed.gates.failures.some(f => f.includes("missed fire"))).toBe(true)
    const empty = await replay(pack, undefined, [])
    expect(empty.gates.ok).toBe(false)
  })

  it("rejects an out-of-range ceiling", async () => {
    const pack = makePack([flagRule(true)])
    await expect(
      replay(pack, undefined, [corpusCase("a", true, { "block-flag": "fire" })], { maxFpRateUpper95: 2 }),
    ).rejects.toThrow(RangeError)
  })

  it("ignores a rule in mode off", async () => {
    const pack = makePack([flagRule(true)], { modes: { "block-flag": "off" } })
    const corpus = [corpusCase("flag-on", true, { "block-flag": "fire" })]

    const report = await replay(pack, undefined, corpus)
    expect(report.perRule).toEqual({})
    expect(report.gates.ok).toBe(true)
  })
})

describe("loadCorpus", () => {
  it("rejects an unknown key and a bad expected value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guardpoint-corpus-"))
    try {
      await writeFile(
        join(dir, "unknown-key.yaml"),
        "id: unknown-key\nprojection:\n  text: x\nexpected:\n  r: pass\norigin: test\nsurprise: true\n",
      )
      await writeFile(
        join(dir, "bad-value.yaml"),
        "id: bad-value\nprojection:\n  text: x\nexpected:\n  r: maybe\norigin: test\n",
      )

      const result = await loadCorpus(dir)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        const errors = result.errors.join("\n")
        expect(errors).toContain('unknown field "surprise"')
        expect(errors).toContain('expected.r')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("direct invocation", () => {
  it("recognises the module through an npm bin symlink", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guardpoint-bin-"))
    try {
      const real = join(dir, "cli.mjs")
      const link = join(dir, "guardpoint")
      await writeFile(real, "")
      await symlink(real, link)
      const url = pathToFileURL(await realpath(real)).href
      expect(isDirectInvocation(link, url)).toBe(true)
      expect(isDirectInvocation(real, url)).toBe(true)
      expect(isDirectInvocation(join(dir, "other"), url)).toBe(false)
      expect(isDirectInvocation(undefined, url)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("guardpoint replay CLI", () => {
  const exampleDir = fileURLToPath(
    new URL("../../../../examples/tool-call-guard", import.meta.url),
  )

  function capture(): { io: { out(line: string): void; err(line: string): void }; out: string[]; err: string[] } {
    const out: string[] = []
    const err: string[] = []
    return { out, err, io: { out: line => out.push(line), err: line => err.push(line) } }
  }

  it("replays the example corpus green through main()", async () => {
    const { io, out, err } = capture()
    const code = await main(["replay", exampleDir, "--max-fp-rate", "0.7", "--json"], io)

    expect(err).toEqual([])
    expect(code).toBe(0)
    const report = JSON.parse(out.join("\n"))
    expect(report.gates.ok).toBe(true)
    expect(report.gates.failures).toEqual([])
    expect(Object.keys(report.perRule).sort()).toEqual(["require-evidence", "scope-creep"])
  })

  it("uses the pack's manifest ceiling when --max-fp-rate is absent", async () => {
    const { io, out, err } = capture()
    const code = await main(["replay", exampleDir, "--json"], io)

    expect(err).toEqual([])
    expect(code).toBe(1)
    const report = JSON.parse(out.join("\n"))
    expect(report.gates.ok).toBe(false)
    expect(report.gates.failures.some((failure: string) => failure.includes("above 0.1"))).toBe(true)
  })

  it("exits 2 on a load error", async () => {
    const { io } = capture()
    const code = await main(["replay", join(exampleDir, "missing-pack")], io)
    expect(code).toBe(2)
  })
})
