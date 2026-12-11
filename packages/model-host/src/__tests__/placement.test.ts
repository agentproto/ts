import { describe, expect, it } from "vitest"
import { ModelHostError, creditFactor, emptyLadderError, planOrThrow, planPlacement, type PlacementRule } from "../index"
import { ADAPTER_35, CARD, CREDIT, H100, H100_R2, KEY, L40S, QWEN35, RULE, ctx, target } from "./fixtures"

const ids = (p: { ladder: { target: { id: string } }[] }) => p.ladder.map(r => r.target.id)
const reasons = (p: ReturnType<typeof planPlacement>, id: string) => p.refusals.find(r => r.targetId === id)?.reasons.map(r => r.code)

describe("creditFactor", () => {
  it("base while credit is plentiful and before the ramp", () => {
    expect(creditFactor(Date.UTC(2026, 11, 10), 5000, CREDIT)).toBe(0.15)
  })
  it("1 when the credit is at or under the threshold", () => {
    expect(creditFactor(Date.UTC(2026, 11, 10), 2000, CREDIT)).toBe(1)
    expect(creditFactor(Date.UTC(2026, 11, 10), 10, CREDIT)).toBe(1)
  })
  it("climbs linearly from base to 1 over the ramp, then stays at 1", () => {
    const mid = (CREDIT.rampStartMs + CREDIT.rampEndMs) / 2
    expect(creditFactor(mid, 5000, CREDIT)).toBeCloseTo(0.575, 3)
    expect(creditFactor(CREDIT.rampStartMs, 5000, CREDIT)).toBe(0.15)
    expect(creditFactor(CREDIT.rampEndMs, 5000, CREDIT)).toBe(1)
    expect(creditFactor(CREDIT.rampEndMs + 1e9, 5000, CREDIT)).toBe(1)
  })
  it("refuses nonsense config", () => {
    expect(() => creditFactor(0, 1, { ...CREDIT, base: 0 })).toThrow(RangeError)
    expect(() => creditFactor(0, 1, { ...CREDIT, rampEndMs: CREDIT.rampStartMs })).toThrow(RangeError)
  })
})

describe("planPlacement: ordering", () => {
  it("the L40S beats the H100; the provider with credit beats the card; both orders hold at any credit", () => {
    const p = planPlacement(RULE, [CARD, H100, L40S], ctx())
    expect(ids(p)).toEqual(["a-l40s", "a-h100", "card-h100"])
    const noCredit = planPlacement(RULE, [CARD, H100, L40S], ctx({ creditEur: 0 }))
    expect(ids(noCredit)).toEqual(["a-l40s", "card-h100", "a-h100"])
  })
  it("score = catalog x credit factor, and the catalog cost is left untouched", () => {
    const r = planPlacement(RULE, [L40S], ctx()).ladder[0]!
    expect(r.scoreEurPerHour).toBeCloseTo(1.55 * 0.15, 6)
    expect(r.target.catalogEurPerHour).toBe(1.55)
  })
  it("ties: measured wake delay, then recent failure rate, then id", () => {
    const fast = target({ id: "z", measured: { coldStartSeconds: 100 } })
    const slow = target({ id: "y", measured: { coldStartSeconds: 300 } })
    const unmeasured = target({ id: "x", measured: undefined })
    expect(ids(planPlacement(RULE, [unmeasured, slow, fast], ctx()))).toEqual(["z", "y", "x"])
    const a = target({ id: "a" })
    const b = target({ id: "b", reserve: "r9" })
    expect(ids(planPlacement(RULE, [a, b], ctx({ recentFailureRate: { "prov-a/r1/l40s": 0.4 } })))).toEqual(["b", "a"])
    expect(ids(planPlacement(RULE, [b, a], ctx()))).toEqual(["a", "b"])
  })
})

describe("planPlacement: hard constraints, each refusal says why", () => {
  it("France-only rule drops a target outside France", () => {
    const eu = target({ id: "eu", jurisdiction: "eu" })
    const p = planPlacement({ ...RULE, dataLocation: "france" }, [L40S, eu, CARD], ctx())
    expect(ids(p)).toEqual(["a-l40s"])
    expect(reasons(p, "eu")).toEqual(["data_location"])
    expect(reasons(p, "card-h100")).toContain("data_location")
  })
  it("EU rule keeps France and EU, drops others; EU company only", () => {
    const eu = target({ id: "eu", jurisdiction: "eu", euCompany: false })
    const p = planPlacement({ ...RULE, dataLocation: "eu", euCompanyOnly: true }, [L40S, eu, CARD], ctx())
    expect(ids(p)).toEqual(["a-l40s"])
    expect(reasons(p, "eu")).toEqual(["eu_company"])
  })
  it("allowed providers, cost cap, wake cap", () => {
    const p = planPlacement({ ...RULE, allowedProviders: ["prov-a"], maxCatalogEurPerHour: 2, maxWakeSeconds: 600 }, [L40S, H100, CARD, target({ id: "slow", measured: { coldStartSeconds: 900 } })], ctx())
    expect(ids(p)).toEqual(["a-l40s"])
    expect(reasons(p, "a-h100")).toEqual(["cost_cap"])
    expect(reasons(p, "card-h100")).toContain("provider_not_allowed")
    expect(reasons(p, "slow")).toEqual(["wake_too_slow"])
  })
  it("never a target that is not qualified for (base, quantization, image)", () => {
    const other = target({ id: "other", qualified: [{ ...KEY, image: "serve:b" }] })
    const p = planPlacement(RULE, [L40S, other], ctx())
    expect(ids(p)).toEqual(["a-l40s"])
    expect(reasons(p, "other")).toEqual(["unqualified"])
    expect(ids(planPlacement({ ...RULE, requireQualification: false }, [other], ctx()))).toEqual(["other"])
  })
  it("qualifies the exact adapter digest separately from the base and other adapters", () => {
    const a = "a".repeat(64)
    const b = "b".repeat(64)
    const adapted = target({ id: "adapted", qualified: [{ ...KEY, adapterSha256: a }] })
    expect(ids(planPlacement(RULE, [L40S, adapted], ctx({ qualification: { ...KEY, adapterSha256: a } })))).toEqual(["adapted"])
    expect(ids(planPlacement(RULE, [L40S, adapted], ctx({ qualification: { ...KEY, adapterSha256: b } })))).toEqual([])
    expect(ids(planPlacement(RULE, [L40S, adapted], ctx()))).toEqual(["a-l40s"])
    expect(ids(planPlacement(RULE, [adapted], ctx({ qualification: { ...KEY, adapterSha256: "invalid" } })))).toEqual([])
    expect(planPlacement(RULE, [adapted], ctx({ qualification: { ...KEY, adapterSha256: b } })).refusals[0]?.reasons[0]?.message).toContain(b)
  })
  it("a target without an automatic stop is forbidden for serving", () => {
    const bare = target({ id: "bare", autoStop: { kind: "none" } })
    expect(reasons(planPlacement(RULE, [bare], ctx()), "bare")).toEqual(["no_auto_stop"])
  })
  it("a quota declared full in configuration is skipped, resting pairs are skipped", () => {
    const full = target({ id: "full", declaredFull: true })
    const p = planPlacement(RULE, [full, H100], ctx({ restingPairs: new Set(["prov-a/r1/h100"]) }))
    expect(reasons(p, "full")).toEqual(["quota_declared_full"])
    expect(reasons(p, "a-h100")).toEqual(["resting"])
  })
  it("quantization and tool calling", () => {
    const bf16only = target({ id: "bf", capabilities: { hotLora: true, quantizations: ["bf16"], toolCalling: false } })
    const p = planPlacement({ ...RULE, requireToolCalling: true }, [bf16only], ctx())
    expect(reasons(p, "bf")).toEqual(["quantization_unsupported", "tool_calling_missing"])
  })
  it("restricted data goes only to a provider explicitly cleared for it", () => {
    const rule: PlacementRule = { ...RULE, dataClass: "restricted", providerDataClasses: { "prov-a": ["restricted", "open"] } }
    const p = planPlacement(rule, [L40S, CARD], ctx())
    expect(ids(p)).toEqual(["a-l40s"])
    expect(reasons(p, "card-h100")).toEqual(["data_class"])
    expect(ids(planPlacement({ ...RULE, dataClass: "internal", providerDataClasses: { "prov-b": ["open"] } }, [L40S, CARD], ctx()))).toEqual(["a-l40s"])
  })
})

describe("planPlacement: adapters (hot vs merged)", () => {
  const adapter = (mergedArtifactAvailable: boolean) => ({ base: QWEN35, spec: ADAPTER_35, stack: "serve:c", mergedArtifactAvailable })
  it("hybrid base + adapter: refuses until a merged artifact exists (blue/green), then serves merged", () => {
    const no = planPlacement(RULE, [L40S], ctx({ adapter: adapter(false) }))
    expect(reasons(no, "a-l40s")).toEqual(["adapter_needs_merged"])
    const yes = planPlacement(RULE, [L40S], ctx({ adapter: adapter(true) }))
    expect(yes.ladder[0]!.servingMode).toBe("merged")
  })
  it("verified-effective adapter on that stack is served hot", () => {
    const a = { ...adapter(false), spec: { ...ADAPTER_35, verifiedEffectiveOn: ["serve:c"] } }
    expect(planPlacement(RULE, [L40S], ctx({ adapter: a })).ladder[0]!.servingMode).toBe("hot")
  })
  it("adapter for another base: impossible", () => {
    const a = { ...adapter(true), spec: { ...ADAPTER_35, baseId: "other" } }
    expect(reasons(planPlacement(RULE, [L40S], ctx({ adapter: a })), "a-l40s")).toEqual(["adapter_impossible"])
  })
  it("no adapter: serving mode is base", () => {
    expect(planPlacement(RULE, [L40S], ctx()).ladder[0]!.servingMode).toBe("base")
  })
})

describe("empty ladder -> the closed error that fits", () => {
  it("only-unqualified -> unqualified_target", () => {
    const other = target({ id: "o", qualified: [] })
    expect(() => planOrThrow(RULE, [other], ctx())).toThrowError(expect.objectContaining({ code: "unqualified_target" }))
  })
  it("only-data-class -> data_class_forbidden", () => {
    const rule: PlacementRule = { ...RULE, dataClass: "restricted" }
    expect(() => planOrThrow(rule, [L40S], ctx())).toThrowError(expect.objectContaining({ code: "data_class_forbidden" }))
  })
  it("only resting targets -> transient capacity_unavailable, not a rule error", () => {
    expect(() => planOrThrow(RULE, [H100], ctx({ restingPairs: new Set(["prov-a/r1/h100"]) }))).toThrowError(
      expect.objectContaining({ code: "capacity_unavailable" }),
    )
  })
  it("mixed or no targets -> policy_violation", () => {
    expect(emptyLadderError(planPlacement({ ...RULE, dataLocation: "france" }, [CARD], ctx()))).toBeInstanceOf(ModelHostError)
    expect(() => planOrThrow({ ...RULE, dataLocation: "france" }, [CARD], ctx())).toThrowError(expect.objectContaining({ code: "policy_violation" }))
    expect(() => planOrThrow(RULE, [], ctx())).toThrowError(expect.objectContaining({ code: "policy_violation" }))
  })
  it("returns the plan when a rung exists", () => {
    expect(planOrThrow(RULE, [L40S, H100_R2], ctx()).ladder).toHaveLength(2)
  })
})
