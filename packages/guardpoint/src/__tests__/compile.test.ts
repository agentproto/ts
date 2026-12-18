import { afterEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { DecisionWhen } from "@agentproto/decision"
import { compilePack } from "../compile.js"
import { loadPack, type LoadedRule, type RulesPack } from "../pack.js"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function makeRule(
  rule: Pick<LoadedRule, "id" | "family"> & Partial<LoadedRule>,
): LoadedRule {
  return { path: `rules/${rule.id}.yaml`, version: "1.0.0", ...rule }
}

function makePack(
  rules: LoadedRule[],
  extra: Partial<RulesPack["manifest"]> = {},
): RulesPack {
  return {
    manifest: {
      id: "test-pack",
      version: "1.0.0",
      rules: rules.map(rule => rule.path),
      ...extra,
    },
    rules,
    patterns: [],
    cases: [],
  }
}

async function writeTempPack(manifest: string, files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "guardpoint-compile-"))
  tempDirs.push(dir)
  await writeFile(join(dir, "manifest.yaml"), manifest, "utf8")
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
  return dir
}

describe("compilePack", () => {
  it("compiles active structural and semantic rules and skips off rules", () => {
    const when: DecisionWhen = { field: "tests-passed", eq: false }
    const pack = makePack(
      [
        makeRule({
          id: "require-tests",
          family: "structural",
          when,
          outcome: "fault",
          dispositions: ["block", "rewrite"],
          on_abstain: "escalate",
          correction: "Add tests.",
        }),
        makeRule({
          id: "scope",
          family: "semantic",
          fires: { min: 2, signals: ["form.a", "form.b"] },
          dispositions: ["hold"],
        }),
        makeRule({
          id: "disabled",
          family: "structural",
          when,
          dispositions: ["block"],
        }),
      ],
      { modes: { disabled: "off", scope: "shadow" }, digest: "pack-digest" },
    )

    const compiled = compilePack(pack, pack.manifest.digest ?? "")
    expect(compiled.digest).toBe("pack-digest")
    expect(compiled.spec.id).toBe("test-pack")
    expect(compiled.spec.version).toBe("1.0.0")
    expect(compiled.spec.question).toEqual({
      form: "choice",
      instructions: expect.any(String),
      options: { ok: expect.any(String), fault: expect.any(String) },
    })
    expect(compiled.spec.rungs).toEqual([
      { name: "structural", judge: "structural" },
      { name: "semantic", judge: "semantic" },
    ])
    expect(compiled.rules.map(rule => rule.id)).toEqual(["require-tests", "scope"])
    expect(compiled.rules.find(rule => rule.id === "scope")).toMatchObject({
      mode: "shadow",
      firesMin: 2,
      onAbstain: "pass-counted",
    })
    expect(compiled.rules.find(rule => rule.id === "require-tests")).toMatchObject({
      mode: "enforce",
      dispositions: ["block", "rewrite"],
      onAbstain: "escalate",
      correction: "Add tests.",
    })

    const q = compiled.spec.question
    expect(compiled.structural.answerSync(q, { "tests-passed": false })).toMatchObject({
      status: "answered",
      detail: "require-tests",
    })
    expect(compiled.structural.answerSync(q, { "tests-passed": true })).toMatchObject({
      status: "abstained",
      reason: "no-match",
    })
    expect(compiled.semantic.answerSync(q, { signals: { scope: 2 } })).toMatchObject({
      status: "abstained",
      reason: "no-match",
    })
    expect(compiled.semantic.answerSync(q, { signals: { scope: 1 } })).toMatchObject({
      status: "abstained",
      reason: "no-match",
    })
  })

  it("attaches pack and rule metadata to an enforced semantic answer", () => {
    const pack = makePack([makeRule({
      id: "scope.v1",
      family: "semantic",
      fires: { min: 2, signals: ["x", "y"] },
    })])
    const compiled = compilePack(pack, "pack-digest")
    expect(compiled.semantic.answerSync(compiled.spec.question, {
      signals: { "scope%2Ev1": 2 },
    })).toMatchObject({
      status: "answered",
      calibration: "heuristic",
      rule: { id: "scope.v1", version: "1.0.0", family: "semantic" },
      rulesPack: { id: "test-pack", version: "1.0.0", digest: "pack-digest" },
    })
  })

  it("keeps a manifest choice question with exactly ok and fault", () => {
    const question = {
      form: "choice",
      instructions: "Custom?",
      options: { ok: "fine", fault: "wrong" },
    }
    const pack = makePack([], { question })
    const compiled = compilePack(pack, "")
    expect(compiled.spec.question).toEqual(question)

    const fallback = compilePack(
      makePack([], { question: { ...question, options: { ...question.options, extra: "x" } } }),
      "",
    )
    if (fallback.spec.question.form !== "choice") throw new Error("expected a choice question")
    expect(fallback.spec.question.options).not.toHaveProperty("extra")
  })

  it("carries the manifest budget into the decision spec", () => {
    const compiled = compilePack(makePack([], { budget: { maxLatencyMs: 250 } }), "")
    expect(compiled.spec.budget).toEqual({ maxLatencyMs: 250 })
  })
})

describe("loadPack rule conditions", () => {
  it("refuses a structural rule without when", async () => {
    const dir = await writeTempPack(
      `id: no-when
version: 1.0.0
rules:
  - ./rules/one.yaml
`,
      {
        "rules/one.yaml": `id: one
version: 1.0.0
family: structural
dispositions:
  - block
`,
      },
    )
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes('"when"'))).toBe(true)
  })

  it("refuses a malformed when and an unknown outcome", async () => {
    const dir = await writeTempPack(
      `id: bad-when
version: 1.0.0
rules:
  - ./rules/bad-when.yaml
  - ./rules/bad-outcome.yaml
`,
      {
        "rules/bad-when.yaml": `id: bad-when
version: 1.0.0
family: structural
when:
  field: score
`,
        "rules/bad-outcome.yaml": `id: bad-outcome
version: 1.0.0
family: structural
when:
  field: score
  gte: 1
outcome: maybe
`,
      },
    )
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes('field "when" is invalid'))).toBe(true)
    expect(result.errors.some(error => error.includes('field "outcome" must be one of'))).toBe(true)
  })

  it("refuses when on a semantic rule", async () => {
    const dir = await writeTempPack(
      `id: semantic-when
version: 1.0.0
rules:
  - ./rules/one.yaml
`,
      {
        "rules/one.yaml": `id: one
version: 1.0.0
family: semantic
when:
  field: score
  gte: 1
`,
      },
    )
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some(error => error.includes('only allowed on structural rules'))).toBe(true)
  })
})
