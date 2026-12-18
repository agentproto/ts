import { describe, expect, it } from "vitest"
import type { DecisionWhen, Judge, JudgeAnswer } from "@agentproto/decision"
import { evaluate } from "../evaluate.js"
import type { LoadedRule, RulesPack } from "../pack.js"
import { createRewriteLedger } from "../rewrite-ledger.js"
import type { SeamCapabilities } from "../dispositions.js"

const SEAM: SeamCapabilities = {
  canRewrite: true,
  canHold: true,
  canAnnotate: true,
  budgetMs: 1_000,
}

function makeRule(
  rule: Pick<LoadedRule, "id" | "family"> & Partial<LoadedRule>,
): LoadedRule {
  return { path: `rules/${rule.id}.yaml`, version: "1.0.0", ...rule }
}

function makePack(
  rules: LoadedRule[],
  opts: {
    patterns?: RulesPack["patterns"]
    modes?: RulesPack["manifest"]["modes"]
  } = {},
): RulesPack {
  return {
    manifest: {
      id: "test-pack",
      version: "1.0.0",
      rules: rules.map(rule => rule.path),
      ...(opts.modes !== undefined ? { modes: opts.modes } : {}),
    },
    rules,
    patterns: opts.patterns ?? [],
    cases: [],
  }
}

describe("evaluate undecided choices", () => {
  it.each([
    { canHold: true, expected: "hold" },
    { canHold: false, expected: "block" },
  ])("prevents a send with no matching rule when canHold is $canHold", async ({ canHold, expected }) => {
    const verdict = await evaluate({
      seam: { ...SEAM, canHold },
      pack: makePack([]),
      projection: { text: "No rule matches." },
    })
    expect(verdict.decision.status).toBe("undecided")
    expect(verdict.disposition).toBe(expected)
  })
})

describe("evaluate structural rules", () => {
  it("decides a structural rule on a fact alone, with no model", async () => {
    const when: DecisionWhen = { field: "tests-passed", eq: false }
    const pack = makePack([
      makeRule({
        id: "require-tests",
        family: "structural",
        when,
        dispositions: ["rewrite"],
        correction: "Add the missing tests.",
      }),
    ])

    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "Changed code without tests.", facts: { "tests-passed": false } },
    })

    expect(verdict.disposition).toBe("rewrite")
    expect(verdict.ruleId).toBe("require-tests")
    expect(verdict.ruleVersion).toBe("1.0.0")
    expect(verdict.correction).toBe("Add the missing tests.")
    expect(verdict.decision.status).toBe("decided")
    expect(verdict.decision.decidedBy).toBe("structural")
    expect(verdict.decision.rungs.some(rung => rung.rung === "model")).toBe(false)
  })

  it("uses outcome ok to answer pass", async () => {
    const pack = makePack([
      makeRule({
        id: "clean",
        family: "structural",
        when: { field: "tests-passed", eq: true },
        outcome: "ok",
        dispositions: ["block"],
      }),
    ])

    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "All good.", facts: { "tests-passed": true } },
    })

    expect(verdict.disposition).toBe("pass")
    expect(verdict.ruleId).toBe("clean")
    expect(verdict.decision.decidedBy).toBe("structural")
  })

  it("applies the rewrite ceiling: a third rewrite on the same text is not a rewrite", async () => {
    const pack = makePack([
      makeRule({
        id: "rewrite-it",
        family: "structural",
        when: { field: "tests-passed", eq: false },
        dispositions: ["rewrite"],
      }),
    ])
    const projection = { text: "Same text every time.", facts: { "tests-passed": false } }
    const ledger = createRewriteLedger()

    const first = await evaluate({ seam: SEAM, pack, projection, turnId: "turn-1", ledger })
    const second = await evaluate({ seam: SEAM, pack, projection, turnId: "turn-1", ledger })
    const third = await evaluate({ seam: SEAM, pack, projection, turnId: "turn-1", ledger })

    expect(first.disposition).toBe("rewrite")
    expect(second.disposition).toBe("rewrite")
    expect(third.disposition).toBe("hold")
    expect(third.decision.rungs.some(rung => rung.detail?.includes("ceiling"))).toBe(true)
  })
  it("honors a custom rewrite ceiling", async () => {
    const pack = makePack([makeRule({
      id: "rewrite-it",
      family: "structural",
      when: { field: "needs-rewrite", eq: true },
      dispositions: ["rewrite"],
    })])
    const input = {
      seam: SEAM,
      pack,
      projection: { text: "Same text.", facts: { "needs-rewrite": true } },
      ledger: createRewriteLedger({ max: 1 }),
    }
    expect((await evaluate(input)).disposition).toBe("rewrite")
    expect((await evaluate(input)).disposition).toBe("hold")
  })

})

describe("evaluate semantic rules", () => {
  const patterns = [
    { name: "alpha", patterns: ["alpha"] },
    { name: "beta", patterns: ["beta"] },
  ]
  const rule = makeRule({
    id: "alpha.beta",
    family: "semantic",
    fires: { min: 2, signals: ["form.alpha", "form.beta"] },
    dispositions: ["block"],
    correction: "Narrow the change.",
  })

  it("uses the configured disposition for a matching dotted rule id", async () => {
    const pack = { ...makePack([rule], { patterns }), digest: "pack-digest" }
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "We need alpha and beta here." },
    })
    expect(verdict.disposition).toBe("block")
    expect(verdict.ruleId).toBe("alpha.beta")
    expect(verdict.decision.decidedBy).toBe("semantic")
    expect(verdict.correction).toBe("Narrow the change.")
    expect(verdict.decision.rungs.find(rung => rung.rung === "semantic")).toMatchObject({
      calibration: "heuristic",
      rule: { id: "alpha.beta", version: "1.0.0", family: "semantic" },
    })
    expect(verdict.decision.rulesPacks).toEqual([
      { id: "test-pack", version: "1.0.0", digest: "pack-digest" },
    ])
    expect(verdict.excerpt).toBe("We need alpha and beta here.")
  })

  it("holds on one signal and retains the partial rule", async () => {
    const pack = makePack([rule], { patterns })
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "Only alpha appears." },
    })
    expect(verdict.disposition).toBe("hold")
    expect(verdict.ruleId).toBe("alpha.beta")
    expect(verdict.correction).toBe("Narrow the change.")
    expect(verdict.decision.status).toBe("undecided")
  })

  it("holds when there are zero signals", async () => {
    const pack = makePack([rule], { patterns })
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "Nothing to see." },
    })
    expect(verdict.disposition).toBe("hold")
    expect(verdict.ruleId).toBeUndefined()
    expect(verdict.decision.status).toBe("undecided")
  })
})

describe("evaluate modes", () => {
  const when: DecisionWhen = { field: "tests-passed", eq: false }
  const rule = makeRule({
    id: "require-tests",
    family: "structural",
    when,
    dispositions: ["rewrite"],
  })
  const projection = { text: "Changed code.", facts: { "tests-passed": false } }

  it("holds an undecided choice independently of the shadow observation", async () => {
    const pack = makePack([rule], { modes: { "require-tests": "shadow" } })
    const verdict = await evaluate({ seam: SEAM, pack, projection })
    expect(verdict.disposition).toBe("hold")
    expect(verdict.observed).toEqual({ ruleId: "require-tests", would: "rewrite" })
    expect(verdict.decision.status).toBe("undecided")
  })

  it.each(["shadow", "warn"] as const)("continues to an enforce rule after a %s match", async mode => {
    const semanticRule = makeRule({
      id: "semantic",
      family: "semantic",
      fires: { min: 1, signals: ["form.change"] },
      dispositions: ["hold"],
    })
    const pack = makePack([rule, semanticRule], {
      modes: { "require-tests": mode },
      patterns: [{ name: "change", patterns: ["changed"] }],
    })
    const verdict = await evaluate({ seam: SEAM, pack, projection })
    expect(verdict.disposition).toBe("hold")
    expect(verdict.decision.decidedBy).toBe("semantic")
  })

  it("does not treat an advisory ok as a deciding answer", async () => {
    const pack = makePack([{ ...rule, outcome: "ok" }], {
      modes: { "require-tests": "warn" },
    })
    expect((await evaluate({ seam: SEAM, pack, projection })).disposition).toBe("hold")
  })

  it("retains a warning while holding an undecided choice", async () => {
    const pack = makePack([rule], { modes: { "require-tests": "warn" } })
    const verdict = await evaluate({ seam: SEAM, pack, projection })
    expect(verdict.disposition).toBe("hold")
    expect(verdict.observed).toBeUndefined()
  })
})

describe("evaluate seam capabilities and abstention", () => {
  it("degrades a hold on a seam that cannot hold and records it in the trace", async () => {
    const pack = makePack([
      makeRule({
        id: "hold-it",
        family: "structural",
        when: { field: "tests-passed", eq: false },
        dispositions: ["hold"],
      }),
    ])
    const verdict = await evaluate({
      seam: { ...SEAM, canHold: false },
      pack,
      projection: { text: "Changed code.", facts: { "tests-passed": false } },
    })

    expect(verdict.disposition).toBe("annotate")
    expect(verdict.degraded).toEqual({ from: "hold", to: "annotate" })
    expect(verdict.decision.rungs.some(rung => rung.detail?.includes("degraded"))).toBe(true)
  })

  const configurationErrorModel: Judge = {
    id: "model",
    kind: "llm",
    forms: ["choice"],
    exposure: "local",
    async answer(): Promise<JudgeAnswer> {
      return { status: "abstained", reason: "configuration-error", latencyMs: 0 }
    },
  }

  function packWithPolicy(
    onAbstain: "hold" | "escalate" | "pass-counted",
    mode?: "shadow" | "warn" | "enforce",
  ): RulesPack {
    return makePack(
      [
        makeRule({
          id: "partial-scope",
          family: "semantic",
          fires: { min: 2, signals: ["form.alpha", "form.beta"] },
          dispositions: ["annotate"],
          on_abstain: onAbstain,
          correction: "Narrow the change.",
        }),
      ],
      {
        patterns: [{ name: "alpha", patterns: ["alpha"] }, { name: "beta", patterns: ["beta"] }],
        ...(mode !== undefined ? { modes: { "partial-scope": mode } } : {}),
      },
    )
  }

  it("applies the partial rules' on_abstain policy on a configuration-error", async () => {
    const pack = packWithPolicy("hold")
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "Only alpha appears." },
      deps: { resolveJudge: judge => (judge === "model" ? configurationErrorModel : undefined) },
    })

    expect(verdict.decision.status).toBe("undecided")
    expect(verdict.abstained).toEqual({ reason: "configuration-error", policy: "hold" })
    expect(verdict.disposition).toBe("hold")
    expect(verdict.ruleId).toBe("partial-scope")
    expect(verdict.ruleVersion).toBe("1.0.0")
    expect(verdict.correction).toBe("Narrow the change.")
    expect(
      verdict.decision.rungs.some(
        rung => rung.rung === "model" && rung.reason === "configuration-error",
      ),
    ).toBe(true)
  })

  it.each(["hold", "escalate"] as const)("observes %s independently of the undecided hold", async policy => {
    const pack = packWithPolicy(policy, "shadow")
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "Only alpha appears." },
      deps: { resolveJudge: judge => (judge === "model" ? configurationErrorModel : undefined) },
    })

    expect(verdict.abstained).toEqual({ reason: "configuration-error", policy })
    expect(verdict.disposition).toBe("hold")
    expect(verdict.observed).toEqual({ ruleId: "partial-scope", would: policy === "hold" ? "hold" : "annotate" })
    expect(verdict.ruleId).toBe("partial-scope")
    expect(verdict.correction).toBe("Narrow the change.")
  })

  it("holds the undecided choice in warn mode", async () => {
    const pack = packWithPolicy("hold", "warn")
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "Only alpha appears." },
      deps: { resolveJudge: judge => (judge === "model" ? configurationErrorModel : undefined) },
    })

    expect(verdict.abstained).toEqual({ reason: "configuration-error", policy: "hold" })
    expect(verdict.disposition).toBe("hold")
    expect(verdict.observed).toBeUndefined()
    expect(verdict.ruleId).toBe("partial-scope")
  })

  it("records pass-counted and holds when no rule matches", async () => {
    const pack = packWithPolicy("hold")
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "Nothing matches." },
      deps: { resolveJudge: judge => (judge === "model" ? configurationErrorModel : undefined) },
    })

    expect(verdict.decision.status).toBe("undecided")
    expect(verdict.abstained).toEqual({ reason: "configuration-error", policy: "pass-counted" })
    expect(verdict.disposition).toBe("hold")
  })

  it("rewrites rather than blocks a fault decided by the model rung", async () => {
    const modelJudge: Judge = {
      id: "model",
      kind: "llm",
      forms: ["choice"],
      exposure: "local",
      async answer(): Promise<JudgeAnswer> {
        return {
          status: "answered",
          probabilities: { ok: 0, fault: 1 },
          calibration: "native",
          latencyMs: 0,
        }
      },
    }
    const pack = makePack([
      makeRule({
        id: "never",
        family: "structural",
        when: { field: "never", eq: true },
        dispositions: ["block"],
      }),
    ])
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "No rule fires.", facts: { never: false } },
      deps: { resolveJudge: judge => (judge === "model" ? modelJudge : undefined) },
    })

    expect(verdict.decision.decidedBy).toBe("model")
    expect(verdict.disposition).toBe("rewrite")
  })
})

describe("evaluate signal conditions and excerpts", () => {
  const patterns = [{ name: "evidence", patterns: ["missing-test"] }]

  it("shares pattern boundaries and quote handling with signal detection", async () => {
    const pack = makePack([makeRule({
      id: "reference",
      family: "structural",
      when: { field: "form.reference", eq: true },
      dispositions: ["annotate"],
    })], {
      patterns: [{
        name: "reference",
        directives: ["#! ignore-quotes: true"],
        patterns: ["42"],
      }],
    })
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: 'Quoted "42". See ref42b.' },
    })
    expect(verdict.excerpt).toBe("See ref42b.")
  })

  it("supports a condition on form.<name> and returns the first matching sentence", async () => {
    const pack = makePack(
      [
        makeRule({
          id: "evidence-check",
          family: "structural",
          when: { field: "form.evidence", eq: true },
          dispositions: ["annotate"],
        }),
      ],
      { patterns },
    )
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "First sentence. The missing-test is here. Third sentence." },
    })
    expect(verdict.disposition).toBe("annotate")
    expect(verdict.excerpt).toBe("The missing-test is here.")
  })

  it("supports a condition on form.<name>.count", async () => {
    const pack = makePack(
      [
        makeRule({
          id: "evidence-count",
          family: "structural",
          when: { field: "form.evidence.count", gte: 1 },
          dispositions: ["annotate"],
        }),
      ],
      { patterns },
    )
    const verdict = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "The missing-test is here." },
    })
    expect(verdict.disposition).toBe("annotate")
    expect(verdict.excerpt).toBe("The missing-test is here.")
  })

  it("reads form.x and form.x.count in the same pack", async () => {
    const pack = makePack(
      [
        makeRule({
          id: "count-rule",
          family: "structural",
          when: { field: "form.x.count", gte: 2 },
          dispositions: ["annotate"],
        }),
        makeRule({
          id: "bool-rule",
          family: "structural",
          when: { field: "form.x", eq: true },
          dispositions: ["rewrite"],
        }),
      ],
      { patterns: [{ name: "x", patterns: ["tick"] }] },
    )

    const twoTicks = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "tick. Tick." },
    })
    expect(twoTicks.ruleId).toBe("count-rule")
    expect(twoTicks.disposition).toBe("annotate")

    const oneTick = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "tick." },
    })
    expect(oneTick.ruleId).toBe("bool-rule")
    expect(oneTick.disposition).toBe("rewrite")
  })

  it("reads plain facts and facts whose names contain a dot", async () => {
    const pack = makePack([
      makeRule({
        id: "dotted-fact",
        family: "structural",
        when: { field: "scope.clean", eq: false },
        dispositions: ["annotate"],
      }),
      makeRule({
        id: "plain-fact",
        family: "structural",
        when: { field: "ready", eq: true },
        dispositions: ["rewrite"],
      }),
    ])

    const dotted = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "x", facts: { ready: true, "scope.clean": false } },
    })
    expect(dotted.ruleId).toBe("dotted-fact")
    expect(dotted.disposition).toBe("annotate")

    const plain = await evaluate({
      seam: SEAM,
      pack,
      projection: { text: "x", facts: { ready: true, "scope.clean": true } },
    })
    expect(plain.ruleId).toBe("plain-fact")
    expect(plain.disposition).toBe("rewrite")
  })
})
