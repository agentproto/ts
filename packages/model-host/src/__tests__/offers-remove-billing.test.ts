import { describe, expect, it } from "vitest"
import { FakeClock, FakeDriver } from "../testing"
import { billedSeconds, hourlyCostByPhaseEur, type MachineOffer } from "../index"
import { L40S } from "./fixtures"

const offer = (o: Partial<MachineOffer> & Pick<MachineOffer, "flavor">): MachineOffer => ({
  provider: "fake",
  jurisdiction: "eu",
  accelerator: "gpu-a",
  acceleratorCount: 1,
  price: { amount: 1, currency: "USD" },
  availability: "available",
  source: "read",
  fetchedAt: "2026-12-13T00:00:00Z",
  ...o,
})

describe("listOffers", () => {
  it("returns offers that a caller can filter by jurisdiction, GPU memory and availability; quota stays absent when unknown", async () => {
    const d = new FakeDriver(new FakeClock(), {})
    d.offers = [
      offer({ flavor: "a", gpuMemoryGb: 24, availability: "available" }),
      offer({ flavor: "b", gpuMemoryGb: 16, availability: "available" }),
      offer({ flavor: "c", gpuMemoryGb: 80, jurisdiction: "other", availability: "scarce", quota: { max: 2, used: 1 } }),
    ]
    const all = await d.listOffers()
    expect(all).toHaveLength(3)
    expect(all.find(o => o.flavor === "a")).not.toHaveProperty("quota")
    const picked = all.filter(o => o.jurisdiction === "eu" && (o.gpuMemoryGb ?? 0) >= 24 && o.availability === "available")
    expect(picked.map(o => o.flavor)).toEqual(["a"])
    expect(all[0]!.price).toEqual({ amount: 1, currency: "USD" })
  })
})

describe("remove vs stop", () => {
  it("stop leaves the deployment stopped, remove makes it absent", async () => {
    const clock = new FakeClock()
    const d = new FakeDriver(clock, {})
    await d.wakePing(L40S, { requestId: "r" })
    await d.stop(L40S)
    expect((await d.state(L40S)).phase).toBe("stopped")
    await d.remove(L40S)
    expect((await d.state(L40S)).phase).toBe("absent")
    expect(d.stats(L40S).phase).toBe("absent")
  })
})

describe("billed phases", () => {
  const min = (n: number) => n * 60
  const durations = { starting: min(5), ready: min(10) }
  it("counts 15 minutes with billedPhases [starting, ready], 10 without", () => {
    expect(billedSeconds(durations, { billedPhases: ["starting", "ready"] })).toBe(min(15))
    expect(billedSeconds(durations, {})).toBe(min(10))
    expect(billedSeconds(durations, undefined)).toBe(min(10))
  })
  it("does not count a phase twice and ignores unusable durations", () => {
    expect(billedSeconds({ ready: 60, starting: -5, queued: Number.NaN }, { billedPhases: ["ready", "ready", "starting", "queued"] })).toBe(60)
  })
  it("feeds the cost: 15 min at 2 EUR/h = 0.5, 10 min = 0.333333", () => {
    const base = { catalogEurPerHour: 2 }
    expect(hourlyCostByPhaseEur({ ...base, hourlyPricing: { billedPhases: ["starting", "ready"] } }, durations)).toBe(0.5)
    expect(hourlyCostByPhaseEur(base, durations)).toBeCloseTo(0.333333, 6)
  })
})
