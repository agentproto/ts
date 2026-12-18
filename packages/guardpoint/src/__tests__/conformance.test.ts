import { afterEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createCircuitBreaker, type Judge } from "@agentproto/decision"
import { evaluate } from "../evaluate.js"
import { loadCorpus } from "../corpus.js"
import { loadPack, type RulesPack } from "../pack.js"
import { replay } from "../replay.js"
import type { SeamCapabilities } from "../dispositions.js"

const tempDirs: string[] = []

const SEAM: SeamCapabilities = {
  canRewrite: true,
  canHold: true,
  canAnnotate: true,
  budgetMs: 1_000,
}

const SEMANTIC_PACK_MANIFEST = `id: partial-scope
version: 1.0.0
rules:
  - ./rules/partial-scope.yaml
patterns: ./patterns
`

const SEMANTIC_PACK_FILES: Record<string, string> = {
  "rules/partial-scope.yaml": `id: partial-scope
version: 1.0.0
family: semantic
fires:
  min: 2
  signals:
    - form.alpha
    - form.beta
dispositions:
  - annotate
on_abstain: hold
`,
  "patterns/alpha.txt": "alpha\n",
  "patterns/beta.txt": "beta\n",
}

async function writePack(
  manifest: string,
  files: Record<string, string> = {},
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "guardpoint-conformance-"))
  tempDirs.push(dir)
  await writeFile(join(dir, "manifest.yaml"), manifest, "utf8")
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
  return dir
}

async function load(packDir: string): Promise<{ pack: RulesPack; digest: string }> {
  const result = await loadPack(packDir)
  if (!result.ok) throw new Error(result.errors.join("; "))
  return { pack: result.pack, digest: result.digest }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe("guardpoint conformance", () => {
  it("refuses an invalid pack", async () => {
    const dir = await writePack(
      `id: invalid-pack
version: 1.0.0
rules:
  - ./rules/bad.yaml
extra: true
`,
      { "rules/bad.yaml": "id: bad\nversion: 1.0\nfamily: structural\n" },
    )
    const result = await loadPack(dir)
    expect(result.ok).toBe(false)
    if (result.ok) return
    const errors = result.errors.join("\n")
    expect(errors).toContain('unknown field "extra"')
    expect(errors).toContain("rules/bad.yaml")
    expect(errors).toContain("semver")
  })

  it("reproduces the same digest for the same files", async () => {
    const files = {
      "rules/one.yaml": `id: one
version: 1.0.0
family: structural
when: { field: "ready", eq: true }
`,
      "patterns/sample.txt": "alpha\n",
      "cases/one.yaml": "name: one\n",
    }
    const manifest = `id: stable-digest
version: 1.0.0
rules:
  - ./rules/one.yaml
patterns: ./patterns
cases: ./cases
`
    const firstDir = await writePack(manifest, files)
    const secondDir = await writePack(manifest, files)
    const first = await load(firstDir)
    const second = await load(secondDir)
    const again = await load(firstDir)

    expect(first.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(second.digest).toBe(first.digest)
    expect(again.digest).toBe(first.digest)
  })

  it("handles the load failure: an invalid pack is refused and a valid one still evaluates", async () => {
    const validDir = await writePack(
      `id: valid-pack
version: 1.0.0
rules:
  - ./rules/clean.yaml
`,
      {
        "rules/clean.yaml": `id: clean
version: 1.0.0
family: structural
when: { field: "projection.truncated", eq: false }
outcome: ok
`,
      },
    )
    const invalidDir = await writePack(`id: [unclosed\n`)
    const valid = await loadPack(validDir)
    expect(valid.ok).toBe(true)

    const reload = await loadPack(invalidDir)
    expect(reload.ok).toBe(false)
    if (!valid.ok) throw new Error(valid.errors.join("; "))

    const verdict = await evaluate({
      seam: SEAM,
      pack: valid.pack,
      projection: { text: "Nothing to correct." },
    })
    expect(verdict.disposition).toBe("pass")
  })

  it("handles the configuration failure: abstains configuration-error and opens the circuit until reset", async () => {
    const { pack } = await load(await writePack(SEMANTIC_PACK_MANIFEST, SEMANTIC_PACK_FILES))
    let t = 1_000
    const breaker = createCircuitBreaker({ now: () => t })
    const configurationError: Judge = {
      id: "model",
      kind: "llm",
      forms: ["choice"],
      exposure: "local",
      async answer() {
        return { status: "abstained", reason: "configuration-error", latencyMs: 0 }
      },
    }

    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "Only alpha appears." },
      deps: {
        circuits: breaker,
        resolveJudge: judge => (judge === "model" ? configurationError : undefined),
      },
    })

    expect(verdict.decision.status).toBe("undecided")
    expect(verdict.abstained).toEqual({ reason: "configuration-error", policy: "hold" })
    expect(verdict.disposition).toBe("hold")
    expect(breaker.gate("model")).toBe("open")

    t += 10 * 60_000
    expect(breaker.gate("model")).toBe("open")
    breaker.reset("model")
    expect(breaker.gate("model")).toBe("closed")
  })

  it("handles the transient failure: the circuit opens after three unavailable answers and a probe closes it", async () => {
    const { pack } = await load(await writePack(SEMANTIC_PACK_MANIFEST, SEMANTIC_PACK_FILES))
    let t = 1_000
    const breaker = createCircuitBreaker({ now: () => t })
    let calls = 0
    let mode: "unavailable" | "answered" = "unavailable"
    const model: Judge = {
      id: "model",
      kind: "llm",
      forms: ["choice"],
      exposure: "local",
      async answer() {
        calls++
        if (mode === "unavailable") {
          return { status: "abstained", reason: "unavailable", latencyMs: 0 }
        }
        return {
          status: "answered",
          probabilities: { ok: 1, fault: 0 },
          calibration: "native",
          latencyMs: 0,
        }
      },
    }
    const run = () =>
      evaluate({
        seam: SEAM,
        pack,
        projection: { text: "Only alpha appears." },
        deps: {
          circuits: breaker,
          resolveJudge: judge => (judge === "model" ? model : undefined),
        },
      })

    for (let i = 0; i < 3; i++) {
      const verdict = await run()
      expect(verdict.abstained).toEqual({ reason: "unavailable", policy: "hold" })
      expect(verdict.disposition).toBe("hold")
    }
    expect(calls).toBe(3)
    expect(breaker.state("model")).toMatchObject({ open: true, consecutiveUnavailable: 3 })

    const circuitOpen = await run()
    expect(circuitOpen.abstained).toEqual({ reason: "circuit-open", policy: "hold" })
    expect(calls).toBe(3)

    t += 60_000
    mode = "answered"
    const recovered = await run()
    expect(calls).toBe(4)
    expect(recovered.decision.decidedBy).toBe("model")
    expect(recovered.disposition).toBe("pass")
    expect(breaker.state("model")).toEqual({ open: false, consecutiveUnavailable: 0 })
  })

  it("handles the latency budget: abstains budget-exhausted before an over-budget rung is called", async () => {
    const dir = await writePack(
      `id: budget-pack
version: 1.0.0
budget:
  maxLatencyMs: 100
rules:
  - ./rules/partial-scope.yaml
patterns: ./patterns
`,
      SEMANTIC_PACK_FILES,
    )
    const { pack } = await load(dir)
    let calls = 0
    const model: Judge = {
      id: "model",
      kind: "llm",
      forms: ["choice"],
      exposure: "local",
      async answer() {
        calls++
        return {
          status: "answered",
          probabilities: { ok: 1, fault: 0 },
          calibration: "native",
          latencyMs: 0,
        }
      },
    }

    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "Only alpha appears." },
      deps: { resolveJudge: judge => (judge === "model" ? model : undefined) },
    })

    expect(calls).toBe(0)
    expect(verdict.decision.status).toBe("undecided")
    expect(verdict.abstained).toEqual({ reason: "budget-exhausted", policy: "hold" })
    expect(verdict.disposition).toBe("hold")
    expect(
      verdict.decision.rungs.some(
        rung => rung.rung === "model" && rung.reason === "budget-exhausted",
      ),
    ).toBe(true)
  })

  it("degrades a hold on a seam that cannot hold", async () => {
    const dir = await writePack(
      `id: hold-pack
version: 1.0.0
rules:
  - ./rules/hold.yaml
`,
      {
        "rules/hold.yaml": `id: hold-me
version: 1.0.0
family: structural
when:
  field: tests-passed
  eq: false
dispositions:
  - hold
`,
      },
    )
    const { pack } = await load(dir)
    const verdict = await evaluate({
      seam: { ...SEAM, canHold: false },
      pack,
      projection: { text: "Changed code.", facts: { "tests-passed": false } },
    })

    expect(verdict.disposition).toBe("annotate")
    expect(verdict.degraded).toEqual({ from: "hold", to: "annotate" })
    expect(verdict.decision.rungs.some(rung => rung.detail?.includes("degraded"))).toBe(true)
  })

  it("refuses a replay whose gate fails", async () => {
    const exampleDir = fileURLToPath(
      new URL("../../../../examples/tool-call-guard", import.meta.url),
    )
    const { pack } = await load(exampleDir)
    const corpus = await loadCorpus(join(exampleDir, "cases"))
    if (!corpus.ok) throw new Error(corpus.errors.join("; "))

    const report = await replay(pack, undefined, corpus.cases)
    expect(report.gates.ok).toBe(false)
    expect(report.gates.failures.some(failure => failure.includes("fp rate"))).toBe(true)
  })
})
