import { describe, expect, it } from "vitest"
import { breakEvenRequestsPerHour, decidePlacement, type ReplicaState } from "../index"
import { H100, L40S, RULE, ctx, target } from "./fixtures"

const TOK = target({
  id: "tok",
  provider: "prov-t",
  kind: "per_token",
  catalogEurPerHour: 0,
  creditEligible: false,
  tokenPricing: { inputEurPerMTok: 0.15, outputEurPerMTok: 0.5 },
})
const replica = (id: string, targetId: string, freeSlots: number, keys: string[] = []): ReplicaState => ({ id, targetId, freeSlots, affinityKeys: new Set(keys) })

describe("breakEvenRequestsPerHour", () => {
  it("3000 in / 400 out, 1.55 EUR/h GPU", () => {
    // 3000*0.15/1e6 + 400*0.5/1e6 = 0.00065 EUR per request
    expect(breakEvenRequestsPerHour(1.55, TOK)).toBeCloseTo(2384.6, 1)
    expect(breakEvenRequestsPerHour(1.55, TOK, { inputTokens: 3000, outputTokens: 400, cachedTokens: 3000 })).toBeGreaterThan(2384)
    expect(breakEvenRequestsPerHour(1.55, { tokenPricing: { inputEurPerMTok: 0, outputEurPerMTok: 0 } })).toBe(Infinity)
    expect(() => breakEvenRequestsPerHour(1.55, L40S)).toThrow(RangeError)
  })
})

describe("decidePlacement", () => {
  const noCredit = ctx({ creditEur: 0 })
  it("hot replica wins over a token lane; affinity breaks ties", () => {
    const reps = [replica("r1", "a-l40s", 2), replica("r2", "a-l40s", 1, ["conv-1"]), replica("r3", "a-l40s", 0, ["conv-1"])]
    const d = decidePlacement(RULE, [L40S, TOK], noCredit, reps, { affinityKey: "conv-1" }).decision
    expect(d).toMatchObject({ action: "use_replica", affinityHit: true })
    expect(d.action === "use_replica" && d.replica.id).toBe("r2")
    const d2 = decidePlacement(RULE, [L40S, TOK], noCredit, reps).decision
    expect(d2.action === "use_replica" && d2.replica.id).toBe("r1")
  })
  it("full replicas fall to the token lane; no wake below break-even, wake above", () => {
    const reps = [replica("r1", "a-l40s", 0)]
    const low = decidePlacement(RULE, [L40S, TOK], noCredit, reps, { expectedRequestsPerHour: 1000 }).decision
    expect(low).toMatchObject({ action: "use_token_lane", wakeReplica: false })
    const high = decidePlacement(RULE, [L40S, TOK], noCredit, reps, { expectedRequestsPerHour: 3000 }).decision
    expect(high).toMatchObject({ action: "use_token_lane", wakeReplica: true })
    expect(high.action === "use_token_lane" && high.wake.ladder.map(r => r.target.id)).toEqual(["a-l40s"])
    expect(high.action === "use_token_lane" && high.breakEvenRequestsPerHour).toBeCloseTo(2384.6, 1)
  })
  it("no token lane: wake on the ladder with the route rule", () => {
    const d = decidePlacement(RULE, [H100, L40S], noCredit, [], { onNoCapacity: "fail" }).decision
    expect(d).toMatchObject({ action: "wake", onNoCapacity: "fail" })
    expect(d.action === "wake" && d.wake.ladder.map(r => r.target.id)).toEqual(["a-l40s", "a-h100"])
    expect(decidePlacement(RULE, [L40S], noCredit).decision).toMatchObject({ action: "wake", onNoCapacity: "wait" })
  })
  it("token lane with no quota left falls back to wake", () => {
    const empty = { ...TOK, limits: { quotaRemaining: 0 } }
    expect(decidePlacement(RULE, [L40S, empty], noCredit).decision.action).toBe("wake")
  })
  it("restricted data refuses an out-of-EU token lane, and wakes on the EU hourly one", () => {
    const us = { ...TOK, jurisdiction: "other" as const, euCompany: false }
    const rule = { ...RULE, dataClass: "restricted" as const, dataLocation: "eu" as const, providerDataClasses: { "prov-a": ["restricted" as const] } }
    const r = decidePlacement(rule, [L40S, us], noCredit)
    expect(r.decision.action).toBe("wake")
    expect(r.plan.refusals.find(x => x.targetId === "tok")?.reasons.map(x => x.code)).toEqual(expect.arrayContaining(["data_location", "data_class"]))
    const only = decidePlacement(rule, [us], noCredit)
    expect(only.decision.action).toBe("refuse")
  })
  it("a hot replica on a refused target is ignored", () => {
    const rule = { ...RULE, allowedProviders: ["prov-t"] }
    const d = decidePlacement(rule, [L40S, TOK], noCredit, [replica("r1", "a-l40s", 5)]).decision
    expect(d.action).toBe("use_token_lane")
  })
  it("credit reorders the ladder but never lifts a catalog cap", () => {
    const credited = H100 // 3.1 EUR/h, credit eligible
    const plain = { ...L40S, creditEligible: false, catalogEurPerHour: 1.55 }
    const withCredit = ctx({ creditEur: 5000, nowMs: Date.UTC(2026, 11, 10) })
    const d = decidePlacement(RULE, [plain, credited], withCredit).decision
    expect(d.action === "wake" && d.wake.ladder.map(r => r.target.id)).toEqual(["a-h100", "a-l40s"])
    const capped = decidePlacement({ ...RULE, maxCatalogEurPerHour: 3 }, [plain, credited], withCredit)
    expect(capped.decision.action === "wake" && capped.decision.wake.ladder.map(r => r.target.id)).toEqual(["a-l40s"])
    expect(capped.plan.refusals[0]?.reasons[0]?.code).toBe("cost_cap")
  })
  it("credit moves the wake threshold of an eligible GPU", () => {
    const d = decidePlacement(RULE, [L40S, TOK], withCreditCtx(), [], { expectedRequestsPerHour: 500 }).decision
    expect(d).toMatchObject({ action: "use_token_lane", wakeReplica: true })
  })
})

const withCreditCtx = () => ctx({ creditEur: 5000 })
