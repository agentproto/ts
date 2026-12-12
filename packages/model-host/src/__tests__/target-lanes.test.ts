import { describe, expect, it } from "vitest"
import { FakeClock, FakeDriver } from "../testing"
import { hourlyCostEur, hourlyEur, planPlacement, scaleTo, tokenCostEur, type ModelRef, type PublishVariant, type ServeDriver } from "../index"
import { L40S, RULE, ctx, target } from "./fixtures"

const PER_TOKEN = target({
  id: "tok",
  kind: "per_token",
  catalogEurPerHour: 0,
  tokenPricing: { inputEurPerMTok: 0.5, cacheEurPerMTok: 0.1, outputEurPerMTok: 2, billingStepTokens: 100, minBilledTokens: 1000 },
  limits: { maxReplicas: 3, quotaRemaining: 2, quotaSource: "declared", maxLoadedAdapters: 4 },
  acceptedFormats: ["adapter", "merged"],
})
const model: ModelRef = { address: "s3://w", fingerprint: "fp1", quantization: "bf16", format: "safetensors" }
const variant: PublishVariant = { model, format: "adapter", name: "v1" }

describe("per-token target", () => {
  it("hourly math does not break and cost is 0/h", () => {
    expect(hourlyEur(PER_TOKEN)).toBe(0)
    const plan = planPlacement(RULE, [L40S, PER_TOKEN], ctx())
    expect(plan.ladder.map(r => r.target.id)).toEqual(["tok", "a-l40s"])
    expect(plan.ladder[0]?.scoreEurPerHour).toBe(0)
  })
  it("prices tokens with step, cache and minimum", () => {
    expect(tokenCostEur(PER_TOKEN, { input: 1_000_000, output: 0 })).toBeCloseTo(0.5, 6)
    expect(tokenCostEur(PER_TOKEN, { input: 1_000_000, cached: 500_000, output: 1_000_000 })).toBeCloseTo(0.25 + 0.05 + 2, 6)
    expect(tokenCostEur(PER_TOKEN, { input: 10, output: 10 })).toBeCloseTo(((100 * 0.5) + (100 * 2) + 800 * 2) / 1e6, 9)
    // output-only below minimum: shortfall billed at the output rate
    expect(tokenCostEur(PER_TOKEN, { input: 0, output: 10 })).toBeCloseTo((1000 * 2) / 1e6, 9)
    // cached-only below minimum: shortfall at the cache rate
    expect(tokenCostEur(PER_TOKEN, { input: 10, cached: 10, output: 0 })).toBeCloseTo((1000 * 0.1) / 1e6, 9)
    // step boundary: 101 tokens bill 200
    expect(tokenCostEur(PER_TOKEN, { input: 0, output: 101 })).toBeCloseTo((1000 * 2) / 1e6, 9)
    expect(tokenCostEur({ tokenPricing: { ...PER_TOKEN.tokenPricing!, minBilledTokens: 0 } }, { input: 0, output: 101 })).toBeCloseTo((200 * 2) / 1e6, 9)
    expect(tokenCostEur(L40S, { input: 1, output: 1 })).toBeUndefined()
  })
})

describe("hourlyCostEur", () => {
  it("applies minimum and step", () => {
    const t = target({ id: "h", catalogEurPerHour: 3.6, hourlyPricing: { billingStepSeconds: 60, minBilledSeconds: 120 } })
    expect(hourlyCostEur(t, 10)).toBeCloseTo(0.12, 6)
    expect(hourlyCostEur(t, 121)).toBeCloseTo(0.18, 6)
    expect(hourlyCostEur(PER_TOKEN, 3600)).toBe(0)
  })
})

describe("FakeDriver scale / publish / verify", () => {
  it("scale(n) works, setMinReplicas is a case of scale, maxReplicas enforced", async () => {
    const d = new FakeDriver(new FakeClock(), {})
    await d.scale(PER_TOKEN, 2)
    expect((await d.state(PER_TOKEN)).minReplicas).toBe(2)
    await d.setMinReplicas(PER_TOKEN, 0)
    expect((await d.state(PER_TOKEN)).minReplicas).toBe(0)
    expect(d.scaleCalls.map(c => c.n)).toEqual([2, 0])
    await expect(d.scale(PER_TOKEN, 4)).rejects.toMatchObject({ code: "quota_exceeded" })
    await expect(d.scale(PER_TOKEN, 1.5)).rejects.toThrow(RangeError)
  })
  it("scaleTo falls back to setMinReplicas for a legacy driver", async () => {
    const calls: number[] = []
    const legacy = { setMinReplicas: async (_t: unknown, n: number) => void calls.push(n) } as unknown as ServeDriver
    await scaleTo(legacy, L40S, 1)
    expect(calls).toEqual([1])
  })
  it("publish / verify / unpublish, refusing an unaccepted format", async () => {
    const d = new FakeDriver(new FakeClock(), {})
    expect((await d.verify(PER_TOKEN, variant)).ok).toBe(false)
    const ref = await d.publish(PER_TOKEN, variant)
    expect(ref).toMatchObject({ kind: "adapter", id: "v1" })
    expect((await d.verify(PER_TOKEN, variant)).ok).toBe(true)
    await d.unpublish(PER_TOKEN, ref)
    expect((await d.verify(PER_TOKEN, variant)).ok).toBe(false)
    await expect(d.publish(PER_TOKEN, { ...variant, format: "gguf" })).rejects.toMatchObject({ code: "unqualified_target" })
  })
})
