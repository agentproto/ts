import { rmSync, symlinkSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import { CourseLoadError, loadCourse, readCourse } from "../load.js"
import { findLeaks, lintCourse } from "../lint.js"
import { main } from "../main.js"
import { validateCourse } from "../validate.js"
import { FIXTURE, scratchCourse } from "./helpers.js"

const scratches: ReturnType<typeof scratchCourse>[] = []
const scratch = () => {
  const s = scratchCourse()
  scratches.push(s)
  return s
}
afterEach(() => scratches.splice(0).forEach((s) => s.cleanup()))

const codes = (issues: { code: string; severity: string }[]) => issues.filter((i) => i.severity === "error").map((i) => i.code)

describe("example course", () => {
  it("loads, keeping the body raw and compiling it to a safe tree", () => {
    const c = loadCourse(FIXTURE)
    expect(c.header.id).toBe("bill-split")
    expect(c.steps.map((s) => s.header.id)).toEqual(["sort-expenses", "write-rule", "check-total"])
    expect(c.steps[0]!.body).toContain('<Cards control="sort" />')
    expect(c.rules).toContain("Never write the learner's answer")
    expect(c.steps[1]!.header.prompt).toBeNull()
  })

  it("validates with every example giving the expected verdict (T5)", async () => {
    const report = await validateCourse(FIXTURE)
    expect(report.issues.filter((i) => i.severity === "error")).toEqual([])
    expect(report.ok).toBe(true)
    const cases = report.steps.flatMap((s) => s.cases)
    expect(cases.length).toBeGreaterThan(15)
    expect(cases.every((c) => c.status === "ok")).toBe(true)
    expect(report.steps.find((s) => s.step === "write-rule")?.judge).toEqual({ source: "fixture", agreed: 8, total: 8 })
    expect(report.durations).toEqual([{ variant: "full", minutes: 25 }, { variant: "short", minutes: 25 }])
  })

  it("carries no expected value, rubric or locked instruction in a card payload (T2, authoring side)", () => {
    const c = loadCourse(FIXTURE)
    for (const s of c.steps) expect(findLeaks(s)).toEqual([])
  })

  it("--require-judge turns a missing judge into an error when no fixture exists", async () => {
    const s = scratch()
    s.edit("exemples-reponses/write-rule.yaml", (t) => t.replace(/    judge_fixture: \{ verdict: unsure \}\n/g, ""))
    const lax = await validateCourse(s.dir)
    expect(lax.ok).toBe(true)
    expect(lax.steps.find((x) => x.step === "write-rule")!.cases.filter((c) => c.status === "skipped")).toHaveLength(2)
    const strict = await validateCourse(s.dir, { requireJudge: true })
    expect(strict.ok).toBe(false)
  })

  it("a judge that disagrees with the examples is an error", async () => {
    const report = await validateCourse(FIXTURE, { judge: { judge: async () => ({ verdict: "unsure" }) } })
    expect(report.ok).toBe(false)
    expect(report.steps.find((x) => x.step === "write-rule")!.judge).toMatchObject({ source: "injected" })
  })
})

describe("authoring rules", () => {
  const lint = (mutate: (s: ReturnType<typeof scratchCourse>) => void) => {
    const s = scratch()
    mutate(s)
    const { course, issues } = readCourse(s.dir)
    return [...issues, ...(course ? lintCourse(course) : [])]
  }

  it("R1: a required write forbids a suggested prompt", () => {
    expect(codes(lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t.replace("prompt: null", 'prompt: "Split it half and half."'))))).toContain("R1")
  })
  it("R2: a required write needs agent_instruction_after_write", () => {
    expect(codes(lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t.replace(/agent_instruction_after_write:.*\n/, ""))))).toContain("R2")
  })
  it("prompt_write must name a text write of the step", () => {
    expect(codes(lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t.replace("prompt: null", "prompt_write: rule"))))).toEqual([])
    expect(codes(lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t.replace("prompt: null", "prompt_write: ghost"))))).toContain("reference")
  })
  it("R4: a blocking control needs a hint", () => {
    expect(codes(lint((s) => s.edit("etapes/03-check-total.mdx", (t) => t.replace(/    hints:\n      - Recompute the share of one person.\n/, ""))))).toContain("R4")
  })
  it("R5: an agent-led step needs an instruction", () => {
    expect(codes(lint((s) => s.edit("etapes/01-sort-expenses.mdx", (t) => t.replace(/agent_instruction:.*\n/, ""))))).toContain("R5")
  })
  it("R6: missing files", () => {
    expect(codes(lint((s) => s.edit("etapes/03-check-total.mdx", (t) => t.replace("blocks/tool.html", "blocks/ghost.html"))))).toContain("R6")
    expect(codes(lint((s) => s.edit("etapes/03-check-total.mdx", (t) => t.replace("pointer: /share }\n    tolerance", "pointer: /nope }\n    tolerance"))))).toContain("R6")
  })
  it("R7: an emitted schema must be usable", () => {
    expect(codes(lint((s) => s.write("blocks/state.schema.json", '{"$ref": "#/x"}')))).toContain("R7")
  })
  it("R8: a judge needs an input that is a required write", () => {
    expect(codes(lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t.replace("  input: rule\n", ""))))).toContain("schema")
    expect(codes(lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t.replace("input: rule", "input: ghost"))))).toContain("R8")
    expect(codes(lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t.replace("required: true", "required: false"))))).toContain("R8")
  })
  it("schema: unknown keys are refused, ids must be unique", () => {
    expect(codes(lint((s) => s.edit("etapes/01-sort-expenses.mdx", (t) => t.replace("duration_min: 5", "duration_min: 5\nsurprise: 1"))))).toContain("schema")
    expect(codes(lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t.replace("id: write-rule", "id: sort-expenses"))))).toContain("schema")
    expect(codes(lint((s) => s.edit("COURSE.md", (t) => t.replace("default_variant: full", "default_variant: nope"))))).toContain("reference")
  })
  it("cards.expected must cover every item", () => {
    expect(codes(lint((s) => s.edit("etapes/01-sort-expenses.mdx", (t) => t.replace(", rent: shared }", " }"))))).toContain("schema")
  })
  it("MDX: forbidden syntax and dangling component references", () => {
    expect(codes(lint((s) => s.edit("etapes/01-sort-expenses.mdx", (t) => t + "\nimport x from 'y'\n")))).toContain("mdx")
    expect(codes(lint((s) => s.edit("etapes/01-sort-expenses.mdx", (t) => t.replace('control="sort"', 'control="ghost"'))))).toContain("mdx_ref")
    expect(codes(lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t.replace('id="rule"', 'id="ghost"'))))).toContain("mdx_ref")
  })
  it("non-leak: the locked instruction must not appear in the body", () => {
    const issues = lint((s) => s.edit("etapes/02-write-rule.mdx", (t) => t + "\nTurn the learner's rule into a short program and run it on the sample expenses.\n"))
    expect(codes(issues)).toContain("leak")
  })
  it("checks/ is only a warning", () => {
    const issues = lint((s) => s.write("checks/readme.txt", "x"))
    expect(issues.some((i) => i.code === "checks_ignored" && i.severity === "warning")).toBe(true)
    expect(codes(issues)).toEqual([])
  })
  it("refuses a link leaving the course folder", () => {
    const s = scratch()
    symlinkSync("/etc", `${s.dir}/blocks/out`)
    expect(codes(readCourse(s.dir).issues)).toContain("link")
  })
  it("loadCourse throws with every problem listed", () => {
    const s = scratch()
    s.edit("etapes/01-sort-expenses.mdx", (t) => t.replace("duration_min: 5", "duration_min: 0"))
    expect(() => loadCourse(s.dir)).toThrow(CourseLoadError)
  })
})

describe("examples review", () => {
  const replay = async (mutate: (s: ReturnType<typeof scratchCourse>) => void) => {
    const s = scratch()
    mutate(s)
    return validateCourse(s.dir)
  }
  it("a good case that is refused is an error; a bad case that passes is an error", async () => {
    const r1 = await replay((s) => s.edit("exemples-reponses/sort-expenses.yaml", (t) => t.replace("groceries: shared, headphones: personal", "groceries: personal, headphones: personal")))
    expect(r1.ok).toBe(false)
    expect(r1.steps.find((x) => x.step === "sort-expenses")!.cases[0]).toMatchObject({ status: "fail", id: "good-1" })
    const r2 = await replay((s) => s.edit("exemples-reponses/sort-expenses.yaml", (t) => t.replace("groceries: personal, headphones: personal", "groceries: shared, headphones: personal")))
    expect(r2.steps.find((x) => x.step === "sort-expenses")!.cases.find((c) => c.id === "bad-1")).toMatchObject({ status: "fail" })
  })
  it("a blocking step without example answers is an error (R4)", async () => {
    const r = await replay((s) => rmSync(`${s.dir}/exemples-reponses/check-total.yaml`))
    expect(codes(r.issues)).toContain("R4")
  })
  it("a borderline outside any_of is refused", async () => {
    const r = await replay((s) => s.edit("exemples-reponses/check-total.yaml", (t) => t.replace("any_of: [not_yet, declared]", "any_of: [passed]")))
    expect(r.ok).toBe(false)
  })
  it("a good write that copies another good example is refused", async () => {
    const r = await replay((s) =>
      s.edit("exemples-reponses/write-rule.yaml", (t) => t.replace("I pay for what I use and we divide the common costs equally.", "Each person pays the same part of the rent and groceries!")),
    )
    expect(r.steps.find((x) => x.step === "write-rule")!.cases.find((c) => c.id === "good-2")!.detail).toMatch(/equals_example/)
  })
  it("declare / human steps: the good case is declared, no bad case required", async () => {
    const s = scratch()
    s.edit("etapes/03-check-total.mdx", (t) => t.replace(/^control:[\s\S]*?(?=^---$)/m, "control:\n  type: declare\n  label: I did it\n"))
    s.write("exemples-reponses/check-total.yaml", "step: check-total\ncases:\n  - id: good-1\n    kind: good\n    input: { declared: true }\n    expect: { verdict: declared, reason: self_declared }\n    events: [{ kind: event, event: prompt_inserted, text: hi }]\n")
    const ok = await validateCourse(s.dir)
    expect(ok.issues.filter((i) => i.severity === "error")).toEqual([])
    s.write("exemples-reponses/check-total.yaml", "step: check-total\ncases:\n  - id: good-1\n    kind: good\n    input: { declared: true }\n    expect: { verdict: passed }\n")
    expect((await validateCourse(s.dir)).ok).toBe(false)
  })
})

describe("course validate command", () => {
  const run = async (args: string[]) => {
    let out = ""
    let err = ""
    const code = await main(args, { out: (t) => (out += t), err: (t) => (err += t) })
    return { code, out, err }
  }
  it("exit codes and output", async () => {
    const ok = await run(["validate", FIXTURE])
    expect(ok.code).toBe(0)
    expect(ok.out).toContain("ok (")
    const json = await run(["validate", FIXTURE, "--json"])
    expect(JSON.parse(json.out).ok).toBe(true)
    const s = scratch()
    s.edit("etapes/01-sort-expenses.mdx", (t) => t.replace(/agent_instruction:.*\n/, ""))
    const bad = await run(["validate", s.dir])
    expect(bad.code).toBe(1)
    expect(bad.out).toContain("[R5]")
    expect((await run(["validate"])).code).toBe(2)
    expect((await run(["nope"])).code).toBe(2)
    expect((await run(["validate", FIXTURE, "--min-judge-cases", "x"])).code).toBe(2)
    expect((await run(["validate", "/does/not/exist"])).code).toBe(1)
  })
})
