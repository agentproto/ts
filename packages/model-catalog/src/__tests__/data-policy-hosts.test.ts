/**
 * Host-level evaluation: regions by INCLUSION, the zero-retention list, and the
 * per-host admitted/refused verdict a launcher shows.
 *
 * The cases that matter are the refusals, because a data rule fails open if a
 * missing value counts as a pass. Each one below pins a way a value can be
 * absent and still look reassuring: a published region set that CONTAINS the
 * wanted code, a host absent from the zero-retention list, a listed host that
 * may copy safety traffic, a list older than its validity window, a router host
 * whose own training rule nobody published.
 *
 * Pure data and pure functions: no network, and a `today` is always passed.
 */

import { describe, expect, it } from "vitest"
import {
  DATA_POLICY_REGISTRY,
  REGION_CODES,
  ZDR_LAYER,
  ZDR_MAX_AGE_DAYS,
  assertDataRequirement,
  evaluateHosts,
  isZdrLayerFresh,
  launchDataPolicyPreview,
  operatorSlugOf,
  satisfiesRequirement,
  validateDataRequirement,
  zdrExpiresAt,
  zdrHostsForModel,
  zdrTagsForOperator,
  type DataPolicyEntry,
  type DataPolicyRegistry,
  type HostFacts,
  type RegionCode,
  type ZdrLayer,
} from "../data-policy/index.js"

const MODELS = Object.keys(ZDR_LAYER.models)
const A_MODEL = MODELS[0]!

/** A facts object with nothing known, to be overridden per case. */
function facts(overrides: Partial<HostFacts> = {}): HostFacts {
  return {
    operator: "acme",
    retention: { kind: "unknown", source: null },
    training: { kind: "unknown", source: null },
    regions: { source: null },
    ...overrides,
  }
}

const SOURCE = { url: "https://example.com/policy", readAt: "2027-01-01" }

describe("a region requirement is an INCLUSION", () => {
  const cases: Array<{
    label: string
    inference: RegionCode[]
    storage: RegionCode[]
    permitted: RegionCode[]
    verdict: "pass" | "refuse"
  }> = [
    { label: "eu everywhere", inference: ["eu"], storage: ["eu"], permitted: ["eu"], verdict: "pass" },
    { label: "eu+us processing", inference: ["eu", "us"], storage: ["eu"], permitted: ["eu"], verdict: "refuse" },
    { label: "eu+us storage", inference: ["eu"], storage: ["eu", "us"], permitted: ["eu"], verdict: "refuse" },
    { label: "us only", inference: ["us"], storage: ["us"], permitted: ["eu"], verdict: "refuse" },
    { label: "eu inside a wider requirement", inference: ["eu"], storage: ["eu"], permitted: ["eu", "us"], verdict: "pass" },
    { label: "global is not a wildcard", inference: ["global"], storage: ["global"], permitted: ["eu"], verdict: "refuse" },
  ]

  for (const testCase of cases) {
    it(`${testCase.label} → ${testCase.verdict}`, () => {
      const verdict = satisfiesRequirement(
        facts({
          regions: { inference: testCase.inference, storage: testCase.storage, source: SOURCE },
        }),
        { regions: testCase.permitted },
      )
      expect(verdict.ok).toBe(testCase.verdict === "pass")
      if (testCase.verdict === "refuse") {
        expect(verdict.unmet).toContain("region_not_permitted")
      }
    })
  }

  it("refuses an unpublished geography rather than reading it as clean", () => {
    const verdict = satisfiesRequirement(facts(), { regions: ["eu"] })
    expect(verdict.ok).toBe(false)
    expect(verdict.unmet).toContain("region_unknown")
  })

  it("refuses a half-published geography", () => {
    const processingOnly = satisfiesRequirement(
      facts({ regions: { inference: ["eu"], source: SOURCE } }),
      { regions: ["eu"] },
    )
    expect(processingOnly.ok).toBe(false)

    const storageOnly = satisfiesRequirement(
      facts({ regions: { storage: ["eu"], source: SOURCE } }),
      { regions: ["eu"] },
    )
    expect(storageOnly.ok).toBe(false)
  })

  it("rejects an empty region list at load time", () => {
    expect(validateDataRequirement({ regions: [] })).not.toEqual([])
    expect(() => assertDataRequirement({ regions: [] })).toThrow(/omit it to demand nothing/)
    expect(validateDataRequirement({ regions: ["eu"], maxRetentionDays: 0 })).toEqual([])
  })

  it("keeps the vocabulary closed", () => {
    expect(REGION_CODES).toEqual(["eu", "uk", "ch", "us", "global", "cn", "other"])
  })
})

describe("the zero-retention layer", () => {
  it("is trusted for its window and dated", () => {
    expect(ZDR_MAX_AGE_DAYS).toBe(7)
    expect(zdrExpiresAt()).toBe("2027-01-08")
    expect(isZdrLayerFresh(ZDR_LAYER, "2027-01-08")).toBe(true)
    expect(isZdrLayerFresh(ZDR_LAYER, "2027-01-09")).toBe(false)
  })

  it("carries the source and the read date with every fact", () => {
    const lookup = zdrHostsForModel(A_MODEL, { today: "2027-01-03" })
    expect(lookup.sourceUrl).toBe("https://openrouter.ai/api/v1/endpoints/zdr")
    expect(lookup.fetchedAt).toBe("2027-01-01")
    expect(lookup.fresh).toBe(true)
    expect(lookup.hosts.length).toBeGreaterThan(0)
  })

  it("turns stale rather than repeating a promise", () => {
    const stale = zdrHostsForModel(A_MODEL, { today: "2027-02-01" })
    expect(stale.fresh).toBe(false)
    // The facts are still listed, so a surface can say "as of 2027-01-01"; the
    // evaluator is what refuses to use them.
    expect(stale.hosts.length).toBeGreaterThan(0)
    const verdict = evaluateHosts({
      model: A_MODEL,
      hosts: [{ operator: stale.hosts[0]!.operatorSlug, tag: stale.hosts[0]!.tag }],
      requirement: { zdr: true },
      today: "2027-02-01",
    })
    expect(verdict.hosts[0]?.allowed).toBe(false)
    expect(verdict.hosts[0]?.unmet).toContain("zdr_not_listed")
    expect(verdict.hosts[0]?.retention.kind).toBe("unknown")
  })

  it("separates an operator from its tags", () => {
    expect(operatorSlugOf("doubleword/fp8/us", "Doubleword")).toBe("doubleword")
    expect(operatorSlugOf("google-vertex/global", "Google")).toBe("google-vertex")
    expect(operatorSlugOf("modelrun", "ModelRun")).toBe("modelrun")

    const perOperator = zdrTagsForOperator(A_MODEL, "modelrun", { today: "2027-01-02" })
    for (const host of perOperator) expect(host.operatorSlug).toBe("modelrun")
  })

  it("keeps the committed table self-consistent", () => {
    // Every tag a model row names must have an operator, or a verdict would
    // report a host it cannot name. The generator enforces it; this pins the
    // committed file against a hand edit.
    const modelEntries = Object.entries(ZDR_LAYER.models)
    expect(modelEntries.length).toBeGreaterThan(100)
    for (const [model, rows] of modelEntries) {
      for (const [tag, flag] of Object.entries(rows)) {
        expect(ZDR_LAYER.hosts[tag], `${model} names the unknown tag ${tag}`).toBeTypeOf("string")
        expect(typeof flag).toBe("boolean")
      }
    }
    expect(ZDR_LAYER.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(zdrExpiresAt()).toBe(zdrExpiresAt(ZDR_LAYER))
  })

  it("answers empty for a model the list does not carry", () => {
    const lookup = zdrHostsForModel("acme/not-a-model", { today: "2027-01-02" })
    expect(lookup.hosts).toEqual([])
    expect(lookup.fresh).toBe(true)
  })

  it("keeps safety_retention per (model, tag), not per tag", () => {
    // The payload carries tags whose flag differs between models; a per-tag
    // flag would flatten exactly the distinction that refuses a zdr requirement.
    const flagged: string[] = []
    for (const [model, rows] of Object.entries(ZDR_LAYER.models)) {
      for (const [tag, flag] of Object.entries(rows)) {
        if (flag) flagged.push(`${model}\u0000${tag}`)
      }
    }
    expect(flagged.length).toBeGreaterThan(0)

    const byTag = new Map<string, boolean>()
    for (const pair of flagged) byTag.set(pair.split("\u0000")[1]!, true)
    const cleanShare = [...byTag.keys()].some((tag) =>
      Object.values(ZDR_LAYER.models).some((rows) => rows[tag] === false),
    )
    expect(cleanShare).toBe(true)
  })
})

describe("per-host evaluation", () => {
  const layer: ZdrLayer = {
    sourceUrl: "https://example.com/zdr",
    fetchedAt: "2027-01-01",
    hosts: { modelrun: "ModelRun", "wafer/us": "Wafer", "vertex/global": "Vertex" },
    models: {
      "deepseek/deepseek-v4.1-flash-1017": { modelrun: false, "wafer/us": false },
      "acme/flagged": { "vertex/global": true },
    },
  }

  const routerEntry: DataPolicyEntry = structuredClone(
    DATA_POLICY_REGISTRY.entries.find((entry) => entry.id === "openrouter-paid")!,
  )

  it("admits the listed host and refuses the absent one, with reasons", () => {
    const evaluation = evaluateHosts({
      model: "deepseek/deepseek-v4.1-flash-1017",
      hosts: [{ operator: "modelrun" }, { operator: "baidu" }],
      requirement: { maxRetentionDays: 0 },
      zdr: layer,
      today: "2027-01-02",
    })
    expect(evaluation.admitted).toEqual(["modelrun"])
    const baidu = evaluation.hosts.find((host) => host.operator === "baidu")
    expect(baidu?.allowed).toBe(false)
    expect(baidu?.unmet).toEqual(["retention_unknown"])
    expect(evaluation.refusedByReason).toEqual({ retention_unknown: 1 })
  })

  it("refuses a listed endpoint that may copy safety traffic", () => {
    const evaluation = evaluateHosts({
      model: "acme/flagged",
      hosts: [{ operator: "vertex", tag: "vertex/global" }],
      requirement: { zdr: true },
      zdr: layer,
      today: "2027-01-02",
    })
    expect(evaluation.hosts[0]?.allowed).toBe(false)
    expect(evaluation.hosts[0]?.unmet).toContain("zdr_safety_retention")
    expect(evaluation.hosts[0]?.retention.kind).toBe("unknown")
  })

  it("carries the source and the read date a surface has to show", () => {
    const evaluation = evaluateHosts({
      model: "deepseek/deepseek-v4.1-flash-1017",
      hosts: [{ operator: "modelrun" }],
      zdr: layer,
      today: "2027-01-02",
    })
    expect(evaluation.hosts[0]?.retention).toEqual({
      kind: "zero",
      source: { url: "https://example.com/zdr", readAt: "2027-01-01" },
    })
  })

  it("leaves a router host's own training unknown while naming the access rule", () => {
    const evaluation = evaluateHosts({
      model: "deepseek/deepseek-v4.1-flash-1017",
      hosts: [{ operator: "modelrun" }],
      requirement: { training: "deny" },
      entry: routerEntry,
      zdr: layer,
      today: "2027-01-02",
    })
    // The router's own setting is reported apart, not projected onto the host.
    expect(evaluation.accessTraining).toBe("configurable")
    expect(evaluation.hosts[0]?.training.kind).toBe("unknown")
    expect(evaluation.hosts[0]?.unmet).toEqual(["training_unknown"])
  })

  it("applies an entry's region and training only to the host it is about", () => {
    const pinned = structuredClone(
      DATA_POLICY_REGISTRY.entries.find((entry) => entry.id === "hf-router")!,
    )
    pinned.id = "hf-cerebras"
    pinned.match = { route: "huggingface", accessKind: "relay", inferenceProvider: "cerebras" }
    pinned.hops = [
      {
        operator: "cerebras",
        role: "host",
        inferenceRegion: "European Union",
        inferenceRegions: ["eu"],
        storageRegion: "European Union",
        storageRegions: ["eu"],
      },
    ]
    pinned.training = { kind: "no", byDefault: "no", detail: "No training on this host." }
    // A region and a training rule need the citation that carries them, which is
    // exactly what `validateDataPolicyRegistry` demands of a real entry.
    pinned.evidence = [{ source: "hf", covers: ["conditions", "region", "training"] }]

    const evaluation = evaluateHosts({
      model: "meta-llama/Llama-3.1-8B",
      hosts: [{ operator: "cerebras" }, { operator: "together" }],
      requirement: { regions: ["eu"], training: "deny" },
      entry: pinned,
      zdr: layer,
      today: "2027-01-02",
    })
    const cerebras = evaluation.hosts.find((host) => host.operator === "cerebras")
    expect(cerebras?.allowed).toBe(true)
    expect(cerebras?.regions.inference).toEqual(["eu"])

    const together = evaluation.hosts.find((host) => host.operator === "together")
    expect(together?.allowed).toBe(false)
    expect(together?.unmet).toEqual(
      expect.arrayContaining(["region_unknown", "training_unknown"]),
    )
  })

  it("counts the retention a direct-provider entry attests", () => {
    // A host that is the whole access (a direct provider) publishes its own
    // duration. Reporting it as unknown would refuse every cap for a fact we
    // hold — the false negative the entry exists to prevent.
    const direct = DATA_POLICY_REGISTRY.entries.find((entry) => entry.id === "anthropic-direct")!
    const withinCap = evaluateHosts({
      model: "anthropic/claude-sonnet-5",
      hosts: [{ operator: "Anthropic" }],
      requirement: { maxRetentionDays: 30 },
      entry: direct,
      zdr: layer,
      today: "2027-01-02",
    })
    expect(withinCap.hosts[0]?.retention.kind).toBe("days")
    expect(withinCap.hosts[0]?.retention.days).toBe(30)
    expect(withinCap.hosts[0]?.retention.source?.url).toContain("privacy.claude.com")
    expect(withinCap.hosts[0]?.allowed).toBe(true)

    // The same fact under a zero-retention cap is still refused, with the reason
    // that says "too long" rather than "unknown".
    const underZeroCap = evaluateHosts({
      model: "anthropic/claude-sonnet-5",
      hosts: [{ operator: "Anthropic" }],
      requirement: { maxRetentionDays: 0 },
      entry: direct,
      zdr: layer,
      today: "2027-01-02",
    })
    expect(underZeroCap.hosts[0]?.allowed).toBe(false)
    expect(underZeroCap.hosts[0]?.unmet).toEqual(["retention_above_cap"])
    expect(underZeroCap.refusedByReason).toEqual({ retention_above_cap: 1 })
  })

  it("still refuses a host whose entry publishes no duration", () => {
    // The fallback must not turn "not published" into a pass: an entry whose
    // retention is unknown keeps the host unknown under any cap.
    const unknownEntry = DATA_POLICY_REGISTRY.entries.find((entry) => entry.id === "opencode-direct")!
    const evaluation = evaluateHosts({
      model: "acme/not-a-model",
      hosts: [{ operator: "Configured provider" }],
      requirement: { maxRetentionDays: 30 },
      entry: unknownEntry,
      zdr: layer,
      today: "2027-01-02",
    })
    expect(evaluation.hosts[0]?.retention.kind).toBe("unknown")
    expect(evaluation.hosts[0]?.retention.source).toBeNull()
    expect(evaluation.hosts[0]?.allowed).toBe(false)
    expect(evaluation.hosts[0]?.unmet).toEqual(["retention_unknown"])
  })

  it("labels a record kept until deletion as above the cap, published tail or not", () => {
    const verdict = satisfiesRequirement(
      facts({ retention: { kind: "until-deletion", days: 30, source: SOURCE } }),
      { maxRetentionDays: 30 },
    )
    expect(verdict.ok).toBe(false)
    expect(verdict.unmet).toEqual(["retention_above_cap"])

    const noTail = satisfiesRequirement(
      facts({ retention: { kind: "until-deletion", source: SOURCE } }),
      { maxRetentionDays: 30 },
    )
    expect(noTail.unmet).toEqual(["retention_above_cap"])
  })

  it("calls a cited-but-unnormalized geography unknown, not not-permitted", () => {
    // A region page was read but its geography never became codes: the answer is
    // "we cannot evaluate this", not "this geography was refused".
    const cited = satisfiesRequirement(
      facts({ regions: { source: SOURCE } }),
      { regions: ["eu"] },
    )
    expect(cited.unmet).toEqual(["region_unknown"])

    const halfCited = satisfiesRequirement(
      facts({ regions: { inference: ["eu"], source: SOURCE } }),
      { regions: ["eu"] },
    )
    expect(halfCited.unmet).toEqual(["region_unknown"])
  })

  it("never lets an unknown pass a requirement it was not asked about", () => {
    const verdict = satisfiesRequirement(facts(), {})
    expect(verdict.ok).toBe(true)
    expect(verdict.unmet).toEqual([])
  })

  it("refuses a retention cap against a recorded history", () => {
    const verdict = satisfiesRequirement(
      facts({ retention: { kind: "until-deletion", days: 30, source: SOURCE } }),
      { maxRetentionDays: 0 },
    )
    expect(verdict.ok).toBe(false)
    expect(verdict.unmet).toContain("retention_above_cap")

    const bounded = satisfiesRequirement(
      facts({ retention: { kind: "days", days: 30, source: SOURCE } }),
      { maxRetentionDays: 0 },
    )
    expect(bounded.unmet).toContain("retention_above_cap")

    const withinCap = satisfiesRequirement(
      facts({ retention: { kind: "days", days: 30, source: SOURCE } }),
      { maxRetentionDays: 30 },
    )
    expect(withinCap.ok).toBe(true)
  })

  it("treats a configurable training setting as an unknown", () => {
    const verdict = satisfiesRequirement(facts({ training: { kind: "configurable", source: SOURCE } }), {
      training: "deny",
    })
    expect(verdict.ok).toBe(false)
    expect(verdict.unmet).toContain("training_unknown")

    const yes = satisfiesRequirement(facts({ training: { kind: "yes", source: SOURCE } }), { training: "deny" })
    expect(yes.unmet).toContain("training_not_denied")
  })
})

describe("the three facts travel together", () => {
  it("shows the normalized geography in the access preview beside retention and training", () => {
    // A preview that answers "who" and "how long" but not "which countries"
    // leaves the region requirement unevaluable at the point a person chooses.
    const preview = launchDataPolicyPreview(
      { model: "mistral/mistral-large-4", route: "mistral", accessKind: "api-key", tier: "paid" },
      { now: new Date("2027-01-15T00:00:00Z") },
    )
    expect(preview.entryId).toBe("mistral-api")
    expect(preview.retention?.kind).toBe("days")
    expect(preview.training?.kind).toBe("configurable")
    expect(preview.regions).toEqual([
      { operator: "Mistral AI", inference: ["eu"], storage: ["eu"] },
    ])

    // A hop whose source published no geography stays code-less, not guessed.
    const noCodes = launchDataPolicyPreview({ route: "xai", accessKind: "api-key" })
    expect(noCodes.regions).toEqual([{ operator: "xAI" }])
  })

  it("keeps the access-level retention beside the access-level training", () => {
    const entry = DATA_POLICY_REGISTRY.entries.find((candidate) => candidate.id === "openrouter-paid")!
    const evaluation = evaluateHosts({
      model: "acme/not-a-model",
      hosts: [{ operator: "modelrun" }],
      entry,
      today: "2027-01-02",
    })
    expect(evaluation.accessRetention?.kind).toBe("per-setting")
    expect(evaluation.accessTraining).toBe("configurable")
  })
})

describe("the committed registry with hosts", () => {
  it("resolves a host for a model the list carries", () => {
    const registry: DataPolicyRegistry = DATA_POLICY_REGISTRY
    const entry = registry.entries.find((candidate) => candidate.id === "openrouter-free")!
    const model = MODELS.find((id) => id.includes("deepseek")) ?? A_MODEL
    const lookup = zdrHostsForModel(model, { today: "2027-01-02" })
    const evaluation = evaluateHosts({
      model,
      hosts: lookup.hosts.slice(0, 3).map((host) => ({ operator: host.operatorSlug, tag: host.tag })),
      requirement: { maxRetentionDays: 0 },
      entry,
      today: "2027-01-02",
    })
    expect(evaluation.entryId).toBe("openrouter-free")
    expect(evaluation.hosts.length).toBeGreaterThan(0)
    // Every verdict carries the citation a surface prints, or none when unknown.
    for (const host of evaluation.hosts) {
      if (host.retention.kind === "zero") expect(host.retention.source?.readAt).toBe(ZDR_LAYER.fetchedAt)
    }
  })
})
