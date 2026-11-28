import { describe, expect, it } from "vitest"
import { loadBillingManifest } from "../manifest/index.js"
import { capProblems, createCaps, windowStart, createMemoryCapMeter, createPricer, usageProblems, type CapHit, type UsageCap, type UsageConfig, type UsageEvent } from "../spend/index.js"
import { ManualClock } from "../testing/index.js"
import { loadBillingManifestForTest } from "./cases-kit.js"

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const DAY = 86_400_000
// shopbot: anchor USD at 100 credits per USD, credits with 2 decimals.
const manifest = loadBillingManifestForTest("shopbot")
const ev = (over: Partial<UsageEvent> = {}): UsageEvent => ({ kind: "llm", key: `k${Math.random()}`, accountId: "a", providerCost: { amount: 1, currency: "USD" }, ...over })
// 1 USD of cost at margin 2 = 200 credits charged, 1 USD of provider cost.
const categories = [
  { id: "llm", match: { kind: "llm" }, cost: { source: "measured" as const }, margin: 2 },
  { id: "image", match: { kind: "image" }, cost: { source: "measured" as const }, margin: 2 },
]
function setup(caps: UsageCap[], usageExtra: Partial<UsageConfig> = {}) {
  const clock = new ManualClock(T0)
  const alerts: CapHit[] = []
  const usage: UsageConfig = { categories, caps, ...usageExtra }
  const pricer = createPricer({ manifest, usage })
  const meter = createMemoryCapMeter()
  const engine = createCaps({ manifest, categories: categories.map(c => c.id), caps, meter, clock, onAlert: h => void alerts.push(h) })
  const run = async (e: UsageEvent) => {
    const price = pricer.price(e)
    const verdict = await engine.check(e, price)
    if (verdict.ok) await engine.record(e, price)
    return verdict
  }
  return { clock, alerts, pricer, meter, engine, run }
}

describe("caps case 1: a per-action alert", () => {
  const cap: UsageCap = { id: "turn-high", scope: "action", measure: "credits", above: 150, action: "alert" }
  it("alerts when one action costs more than the threshold, and lets it through", async () => {
    const s = setup([cap])
    const v = await s.run(ev())
    expect(v).toMatchObject({ ok: true })
    expect(v.hits).toEqual([expect.objectContaining({ capId: "turn-high", scope: "action", measure: "credits", action: "alert", limit: 150, value: 200 })])
    expect(s.alerts.map(a => a.capId)).toEqual(["turn-high"])
  })
  it("is silent at or under the threshold", async () => {
    const s = setup([cap])
    expect((await s.run(ev({ providerCost: { amount: 0.75, currency: "USD" } }))).hits).toEqual([]) // exactly 150 credits
    expect(s.alerts).toEqual([])
  })
  it("a throwing alert hook never fails the spend", async () => {
    const clock = new ManualClock(T0)
    const engine = createCaps({ manifest, categories: categories.map(c => c.id), caps: [cap], meter: createMemoryCapMeter(), clock, onAlert: () => { throw new Error("pager down") } })
    const price = createPricer({ manifest, usage: { categories } }).price(ev())
    const v = await engine.check(ev(), price)
    expect(v.ok).toBe(true)
    expect(v.alertErrors).toEqual([{ capId: "turn-high", message: "pager down" }])
  })
})

describe("caps case 2: a refusal at an account window ceiling", () => {
  // 10 USD of provider cost per day per account; each call costs 4 USD.
  const cap: UsageCap = { id: "daily", scope: "account", measure: "providerCost", window: "P1D", max: 10, action: "refuse" }
  const call = (key: string, accountId = "a") => ev({ key, accountId, providerCost: { amount: 4, currency: "USD" } })
  it("lets spend through up to the ceiling and refuses the call that would cross it", async () => {
    const s = setup([cap])
    expect((await s.run(call("1"))).ok).toBe(true) // 4
    expect((await s.run(call("2"))).ok).toBe(true) // 8
    const v = await s.run(call("3")) // 12 > 10
    expect(v).toMatchObject({ ok: false, refusedBy: { capId: "daily", value: 12, limit: 10, action: "refuse" } })
  })
  it("a refused call is not recorded, so a smaller one can still pass", async () => {
    const s = setup([cap])
    await s.run(call("1")); await s.run(call("2")); await s.run(call("3"))
    expect((await s.run(ev({ key: "small", providerCost: { amount: 2, currency: "USD" } }))).ok).toBe(true) // 8 + 2 = 10, not above
  })
  it("is per account", async () => {
    const s = setup([cap])
    await s.run(call("1")); await s.run(call("2"))
    expect((await s.run(call("3", "b"))).ok).toBe(true)
  })
  it("the window slides: old spend leaves it", async () => {
    const s = setup([cap])
    await s.run(call("1")); await s.run(call("2"))
    s.clock.advance(DAY - 1)
    expect((await s.run(call("3"))).ok).toBe(false) // still inside the 24 h
    s.clock.advance(2)
    expect((await s.run(call("4"))).ok).toBe(true) // the first two left the window
  })
  it("a replayed key is not counted twice", async () => {
    const s = setup([cap])
    await s.run(call("1")); await s.run(call("2"))
    const again = await s.run(call("2"))
    expect(again.ok).toBe(true) // 8 + 0, the replay of key 2 is excluded from the sum
    expect(await s.meter.sum({ measure: "providerCost", accountId: "a", since: 0 })).toBe(8)
  })
  it("`applies` limits a cap to named categories", async () => {
    const s = setup([{ ...cap, applies: ["image"] }])
    for (const k of ["1", "2", "3"]) expect((await s.run(call(k))).ok).toBe(true) // llm is not covered
    expect((await s.run(ev({ kind: "image", key: "i1", providerCost: { amount: 11, currency: "USD" } }))).ok).toBe(false)
  })
})

describe("caps case 3: a platform-wide ceiling", () => {
  const cap: UsageCap = { id: "fleet", scope: "platform", measure: "providerCost", window: "P1M", max: 10, action: "refuse" }
  it("adds up every account", async () => {
    const s = setup([cap])
    const c = (key: string, accountId: string, amount: number): UsageEvent => ev({ key, accountId, providerCost: { amount, currency: "USD" } })
    expect((await s.run(c("1", "a", 6))).ok).toBe(true)
    expect((await s.run(c("2", "b", 4))).ok).toBe(true)
    expect(await s.run(c("3", "c", 1))).toMatchObject({ ok: false, refusedBy: { capId: "fleet", value: 11 } })
  })
  it("a calendar month window: spend from before the month start leaves it", async () => {
    const s = setup([cap])
    await s.run(ev({ key: "1", providerCost: { amount: 10, currency: "USD" } }))
    s.clock.set(Date.UTC(2026, 11, 21, 12)) // one month and a day later
    expect((await s.run(ev({ key: "2", providerCost: { amount: 10, currency: "USD" } }))).ok).toBe(true)
  })
})

describe("the two units are a parameter, not a default", () => {
  it("the same spend is capped in credits or in provider cost depending on `measure`", async () => {
    // one call: 1 USD of cost = 100 credits of cost, 200 credits charged at margin 2.
    const inCredits = setup([{ id: "c", scope: "account", measure: "credits", max: 150, action: "refuse" }])
    const inCost = setup([{ id: "c", scope: "account", measure: "providerCost", max: 150, action: "refuse" }])
    expect((await inCredits.run(ev())).ok).toBe(false) // 200 credits charged > 150
    expect((await inCost.run(ev())).ok).toBe(true) // 1 USD of cost <= 150
  })
  it("`credits` is the credits charged (price.minor in credits), `providerCost` is in the anchor currency", async () => {
    const s = setup([{ id: "c", scope: "account", measure: "credits", max: 1000, action: "refuse" }])
    await s.run(ev())
    expect(await s.meter.sum({ measure: "credits", accountId: "a", since: 0 })).toBe(200)
    expect(await s.meter.sum({ measure: "providerCost", accountId: "a", since: 0 })).toBe(1)
  })
  it("a euro cost is counted in the anchor currency through fx", async () => {
    const s = setup([{ id: "c", scope: "account", measure: "providerCost", max: 100, action: "refuse" }])
    await s.run(ev({ providerCost: { amount: 1, currency: "EUR" } }))
    expect(await s.meter.sum({ measure: "providerCost", accountId: "a", since: 0 })).toBeCloseTo(1.18, 6)
  })
})

describe("a cap can alert and another refuse on the same call", () => {
  it("reports every hit, refuses on the refusing one", async () => {
    const s = setup([
      { id: "warn", scope: "action", measure: "credits", above: 100, action: "alert" },
      { id: "stop", scope: "action", measure: "credits", max: 150, action: "refuse" },
    ])
    const v = await s.run(ev())
    expect(v).toMatchObject({ ok: false, refusedBy: { capId: "stop" } })
    expect(v.hits.map(h => h.capId).sort()).toEqual(["stop", "warn"])
    expect(s.alerts.map(a => a.capId)).toEqual(["warn"])
  })
})

describe("cap config problems", () => {
  const cats = [{ id: "llm", cost: { source: "measured" as const } }]
  const p = (caps: unknown[]) => capProblems({ categories: cats, caps: caps as UsageCap[] })
  it("accepts a well-formed list", () => {
    expect(p([{ id: "a", scope: "account", measure: "credits", window: "P1D", max: 5, action: "refuse" }, { id: "b", scope: "action", measure: "providerCost", above: 1, action: "alert" }])).toEqual([])
  })
  it("refuses duplicates, both or neither of max/above, a bad window, a window on an action cap, unknown categories, non-positive limits", () => {
    expect(p([{ id: "a", scope: "account", measure: "credits", max: 1, action: "refuse" }, { id: "a", scope: "account", measure: "credits", max: 1, action: "refuse" }]).join()).toMatch(/duplicate cap 'a'/)
    expect(p([{ id: "a", scope: "account", measure: "credits", max: 1, above: 1, action: "refuse" }]).join()).toMatch(/exactly one of max or above/)
    expect(p([{ id: "a", scope: "account", measure: "credits", action: "refuse" }]).join()).toMatch(/exactly one of max or above/)
    expect(p([{ id: "a", scope: "account", measure: "credits", window: "1 day", max: 1, action: "refuse" }]).join()).toMatch(/window/)
    expect(p([{ id: "a", scope: "action", measure: "credits", window: "P1D", max: 1, action: "refuse" }]).join()).toMatch(/action cap has no window/)
    expect(p([{ id: "a", scope: "account", measure: "credits", max: 1, action: "refuse", applies: ["nope"] }]).join()).toMatch(/unknown category 'nope'/)
    expect(p([{ id: "a", scope: "account", measure: "credits", max: 0, action: "refuse" }]).join()).toMatch(/above 0/)
  })
  it("flows through usageProblems, so a manifest with a bad cap does not load", () => {
    expect(usageProblems(manifest, { categories: cats, caps: [{ id: "a", scope: "account", measure: "credits", action: "refuse" }] }).join()).toMatch(/exactly one/)
  })
  it("createCaps throws on an invalid list at start", () => {
    expect(() => createCaps({ manifest, categories: [], caps: [{ id: "a", scope: "account", measure: "credits", action: "refuse" } as UsageCap], meter: createMemoryCapMeter(), clock: new ManualClock(T0) })).toThrow(/exactly one/)
  })
})

describe("the usage section parses caps", () => {
  const base = `---
schema: billing/v1
name: tee-kit
title: T
version: 0.1.0
assets:
  - { ref: aip://49/USD }
  - ref: T_CREDITS
    name: C
    symbol: C
    decimals: 2
    standard: internal
    ruleSet: { settleOut: false, spendableOn: ["*"], convertEdges: [], transfer: none }
primaryAsset: T_CREDITS
anchor: { currency: USD, creditsPerUnit: 100 }
usage:
  categories:
    - { id: llm, match: { kind: llm }, cost: { source: measured } }
  caps:
    - { id: daily, scope: account, measure: providerCost, window: P1D, max: 10, action: refuse, applies: [llm] }
accounts: { kinds: [user], hierarchy: { maxDepth: 0, funding: [] } }
payer: { strategy: self, owner: [userId] }
rails: []
---
`
  it("reads caps into the handle", () => {
    expect(loadBillingManifest(base, { strategies: [] }).usage?.caps).toEqual([{ id: "daily", scope: "account", measure: "providerCost", window: "P1D", max: 10, action: "refuse", applies: ["llm"] }])
  })
  it("refuses an unknown measure, a missing action and an unknown field", () => {
    expect(() => loadBillingManifest(base.replace("providerCost", "dollars"), { strategies: [] })).toThrow()
    expect(() => loadBillingManifest(base.replace(", action: refuse", ""), { strategies: [] })).toThrow()
    expect(() => loadBillingManifest(base.replace("max: 10", "max: 10, rate: 3"), { strategies: [] })).toThrow()
  })
  it("refuses a cap on an unknown category through the parser", () => {
    expect(() => loadBillingManifest(base.replace("applies: [llm]", "applies: [ghost]"), { strategies: [] })).toThrow(/unknown category 'ghost'/)
  })
})

describe("caps are priced the same under a fixed price", () => {
  it("a fixed-price category counts its credits against a cap; with no cost known, providerCost counts 0", async () => {
    const clock = new ManualClock(T0)
    const usage: UsageConfig = { categories: [{ id: "img", match: { kind: "image" }, fixedPrice: 5 }] }
    const pricer = createPricer({ manifest, usage })
    const caps = createCaps({ manifest, categories: ["img"], caps: [{ id: "c", scope: "action", measure: "credits", above: 4, action: "refuse" }, { id: "p", scope: "action", measure: "providerCost", above: 0.1, action: "refuse" }], meter: createMemoryCapMeter(), clock })
    const e = ev({ kind: "image", providerCost: undefined })
    const v = await caps.check(e, pricer.price(e))
    expect(v).toMatchObject({ ok: false, refusedBy: { capId: "c", value: 5 } })
    expect(v.hits.map(h => h.capId)).toEqual(["c"])
  })
})

describe("review follow-ups", () => {
  it("windowStart clamps month and year ends instead of overflowing into the next month", () => {
    const at = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 12)
    expect(windowStart("P1M", at(2026, 3, 31))).toBe(at(2026, 2, 28)) // not 3 March
    expect(windowStart("P1M", at(2028, 3, 31))).toBe(at(2028, 2, 29)) // leap year
    expect(windowStart("P1M", at(2026, 1, 15))).toBe(at(2025, 12, 15)) // year boundary
    expect(windowStart("P1Y", at(2028, 2, 29))).toBe(at(2027, 2, 28)) // leap day, not 1 March
    expect(windowStart("P1M1D", at(2026, 3, 31))).toBe(at(2026, 2, 27))
  })
  it("a replayed action is not refused again by an action cap once it was recorded", async () => {
    const s = setup([{ id: "turn", scope: "action", measure: "credits", max: 150, action: "refuse" }])
    const e = ev({ key: "same", providerCost: { amount: 0.5, currency: "USD" } }) // 100 credits charged, allowed
    expect((await s.run(e)).ok).toBe(true)
    expect((await s.run(e)).ok).toBe(true) // the retry of an allowed action
    expect((await s.run(ev({ key: "other" }))).ok).toBe(false) // a new, costlier action is still refused (200)
  })
  it("a cap that applies to a category outside the usage config is refused at start", () => {
    expect(() => createCaps({ manifest, categories: ["llm"], caps: [{ id: "a", scope: "account", measure: "credits", max: 1, action: "refuse", applies: ["imgae"] }], meter: createMemoryCapMeter(), clock: new ManualClock(T0) })).toThrow(/unknown category 'imgae'/)
  })
})
