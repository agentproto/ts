import { describe, expect, it } from "vitest"
import { capAdmissionContractCases } from "../contract/index.js"
import { createCaps, createMemoryCapStore, createPricer, type CapHit, type UsageCap, type UsageEvent } from "../spend/index.js"
import type { ConformanceCase } from "../testing/conformance.js"
import { ManualClock } from "../testing/index.js"
import { loadBillingManifestForTest } from "./cases-kit.js"

describe("cap admission contract cases, memory store", () => {
  for (const c of capAdmissionContractCases({ caps: () => { const s = createMemoryCapStore(); return { a: s, b: s } } }) as ConformanceCase[]) {
    it(c.name, c.run)
  }
})

// shopbot: 1 USD of provider cost at margin 2 = 200 credits charged.
const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const manifest = loadBillingManifestForTest("shopbot")
const categories = [{ id: "llm", match: { kind: "llm" }, cost: { source: "measured" as const }, margin: 2 }]
const ev = (key: string, usd = 1, accountId = "a"): UsageEvent => ({ kind: "llm", key, accountId, providerCost: { amount: usd, currency: "USD" } })

function setup(caps: UsageCap[], clock = new ManualClock(T0)) {
  const alerts: CapHit[] = []
  const store = createMemoryCapStore()
  const pricer = createPricer({ manifest, usage: { categories, caps } })
  const engine = createCaps({ manifest, categories: ["llm"], caps, meter: store, clock, onAlert: h => void alerts.push(h) })
  const admit = (e: UsageEvent) => engine.admit(e, pricer.price(e))
  return { clock, alerts, store, admit }
}

describe("CapsEngine.admit (CAP4)", () => {
  it("an action cap refusal short-circuits and writes nothing", async () => {
    const s = setup([{ id: "turn", scope: "action", measure: "credits", max: 100, action: "refuse" }])
    const v = await s.admit(ev("k1"))
    expect(v).toMatchObject({ ok: false, refusedBy: { capId: "turn", scope: "action" } })
    expect(await s.store.get("k1")).toBeNull()
    expect(await s.store.sum({ measure: "credits", since: 0 })).toBe(0)
  })
  it("an alert-only admission records a row, counted once, and alerts once", async () => {
    const s = setup([{ id: "acct-alert", scope: "account", measure: "credits", max: 100, action: "alert" }])
    const first = await s.admit(ev("k1"))
    expect(first).toMatchObject({ ok: true, replayed: false })
    expect(first.hits.map(h => h.capId)).toEqual(["acct-alert"])
    const again = await s.admit(ev("k1"))
    expect(again).toMatchObject({ ok: true, replayed: true, hits: [] })
    expect(s.alerts).toHaveLength(1)
    expect(await s.store.sum({ measure: "credits", since: 0 })).toBe(200)
  })
  it("a refusing account cap: equal to the threshold passes, a unit above refuses, a refused key is evaluated again", async () => {
    const s = setup([{ id: "acct", scope: "account", measure: "credits", max: 300, action: "refuse" }])
    expect(await s.admit(ev("k1", 1))).toMatchObject({ ok: true }) // 200
    expect(await s.admit(ev("k2", 0.5))).toMatchObject({ ok: true }) // 300: equal is allowed
    expect(await s.admit(ev("k3", 0.01))).toMatchObject({ ok: false, refusedBy: { capId: "acct", scope: "account" } })
    expect(await s.store.get("k3")).toBeNull()
  })
  it("a replay of an admitted key answers before any cap is evaluated; a changed request is a conflict", async () => {
    const s = setup([{ id: "acct", scope: "account", measure: "credits", max: 300, action: "refuse" }])
    await s.admit(ev("k1", 1))
    await s.admit(ev("k2", 0.5)) // the account is now at its threshold
    expect(await s.admit(ev("k1", 1))).toMatchObject({ ok: true, replayed: true }) // would cross the cap if evaluated again
    expect(await s.admit(ev("k1", 2))).toMatchObject({ ok: false, conflict: expect.objectContaining({ storedHash: expect.stringMatching(/^[0-9a-f]{64}$/) }) })
    expect(await s.store.sum({ measure: "credits", since: 0 })).toBe(300)
  })
  it("a month window includes its lower boundary and steps back on the UTC calendar with a clamped day", async () => {
    const clock = new ManualClock(Date.UTC(2026, 1, 28, 12)) // 28 Feb
    const s = setup([{ id: "month", scope: "account", measure: "credits", max: 200, window: "P1M", action: "refuse" }], clock)
    expect(await s.admit(ev("old"))).toMatchObject({ ok: true }) // 28 Feb 12:00
    clock.set(Date.UTC(2026, 2, 31, 12)) // 31 March: one month back is 28 February 12:00 exactly, the clamped day
    expect(await s.admit(ev("edge"))).toMatchObject({ ok: false, refusedBy: { capId: "month" } }) // the boundary entry counts
    clock.set(Date.UTC(2026, 2, 31, 12, 0, 1))
    expect(await s.admit(ev("edge"))).toMatchObject({ ok: true }) // one second later it has slid out
  })
  it("the memory store records one key once even when two adds race", async () => {
    const store = createMemoryCapStore()
    const entry = (credits: number) => ({ key: "same", accountId: "a", categoryId: "llm", at: T0, credits, providerCost: 0 })
    await Promise.all([store.add(entry(1)), store.add(entry(2))])
    // one of the two wins (the order in which the digests resume is not guaranteed); exactly one row is counted
    const credits = (await store.get("same"))!.credits
    expect([1, 2]).toContain(credits)
    expect(await store.sum({ measure: "credits", since: 0 })).toBe(credits)
  })
  it("needs a BillingCapStore as the meter", async () => {
    const clock = new ManualClock(T0)
    const { createMemoryCapMeter } = await import("../spend/index.js")
    const engine = createCaps({ manifest, categories: ["llm"], caps: [], meter: createMemoryCapMeter(), clock })
    const pricer = createPricer({ manifest, usage: { categories } })
    await expect(engine.admit(ev("k"), pricer.price(ev("k")))).rejects.toThrow(/BillingCapStore/)
  })
})
