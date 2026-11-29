import type { WalletEvent } from "@agentproto/wallet"
import { describe, expect, it } from "vitest"
import { loadBillingManifest } from "../manifest/index.js"
import { canPay, type AccountDirectory, type AccountNode } from "../index.js"
import { createPreflight, createPricer, type UsageConfig, type UsageEvent } from "../spend/index.js"
import { InMemoryStorage, ManualClock } from "../testing/index.js"
import { loadBillingManifestForTest } from "./cases-kit.js"

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
// shopbot: anchor USD at 100 credits, credits with 2 decimals (1 credit = 100 minor), payer hierarchy/v1, affordability spendable.
const manifest = loadBillingManifestForTest("shopbot")
const asset = manifest.primaryAsset
const part = "SHOPBOT_CREDITS:purchased"

const nodes: Record<string, AccountNode> = {
  org: { id: "org", parentId: null, funding: "pool" },
  user: { id: "user", parentId: "org" },
  solo: { id: "solo", parentId: null },
}
const directory: AccountDirectory = { get: async id => nodes[id] ?? null }

const mint = (accountId: string, amount: number, extra: Partial<WalletEvent> = {}): WalletEvent => ({
  id: `mint:${accountId}:${amount}:${Object.keys(extra).join(",")}`, accountId, kind: "mint", asset, partitionId: part, restriction: [], amount, lotId: `lot:${accountId}:${Object.keys(extra).join(",")}`, occurredAt: T0, ...extra,
})
const ev = (over: Partial<UsageEvent> = {}): UsageEvent => ({ kind: "llm", key: "k1", accountId: "user", providerCost: { amount: 1, currency: "USD" }, ...over })

async function setup(usage: UsageConfig, strategies: Record<string, never> = {}) {
  const clock = new ManualClock(T0)
  const storage = new InMemoryStorage(clock)
  const pricer = createPricer({ manifest, usage })
  const engine = createPreflight({ manifest, storage, clock, pricer, directory, strategies })
  return { clock, storage, engine }
}
// 1 USD at margin 1 = 100 credits = 10 000 minor.
const llm = (extra: Record<string, unknown> = {}) => ({ id: "llm", match: { kind: "llm" }, cost: { source: "measured" as const }, margin: 1, ...extra })

describe("preflight: the check before the call, per category", () => {
  it("accepts when the payer can cover the priced amount and reports who pays", async () => {
    const s = await setup({ categories: [llm()] })
    await s.storage.commit("org", [mint("org", 10_000)])
    expect(await s.engine.preflight(ev())).toMatchObject({ ok: true, payerId: "org", payerPath: ["user", "org"], categoryId: "llm", minor: 10_000, check: "spendable" })
  })
  it("refuses with cannot_pay when the payer is short by one minor unit", async () => {
    const s = await setup({ categories: [llm()] })
    await s.storage.commit("org", [mint("org", 9_999)])
    expect(await s.engine.preflight(ev())).toMatchObject({ ok: false, reason: "cannot_pay", payerId: "org", minor: 10_000, detail: expect.stringContaining("'org' cannot cover 10000") })
  })
  it("looks at the PAYER's journal, not the acting account's", async () => {
    const s = await setup({ categories: [llm()] })
    await s.storage.commit("user", [mint("user", 50_000)]) // the child is rich, the pool is empty
    expect(await s.engine.preflight(ev())).toMatchObject({ ok: false, reason: "cannot_pay", payerId: "org" })
  })
  it("a category payer overrides the manifest's strategy: `self` makes the acting account pay", async () => {
    const s = await setup({ categories: [llm({ payer: "self" })] })
    await s.storage.commit("user", [mint("user", 10_000)])
    expect(await s.engine.preflight(ev())).toMatchObject({ ok: true, payerId: "user", payerPath: ["user"] })
  })
  it("`inherit` and an absent payer both follow the manifest", async () => {
    for (const payer of [undefined, "inherit"]) {
      const s = await setup({ categories: [llm(payer ? { payer } : {})] })
      await s.storage.commit("org", [mint("org", 10_000)])
      expect(await s.engine.preflight(ev())).toMatchObject({ ok: true, payerId: "org" })
    }
  })
  it("a payer strategy nobody registered fails closed", async () => {
    const s = await setup({ categories: [llm({ payer: "x-acme:nobody" })] })
    expect(await s.engine.preflight(ev())).toMatchObject({ ok: false, reason: "no_payer" })
  })
  it("a payer strategy the host registered is used", async () => {
    const clock = new ManualClock(T0)
    const storage = new InMemoryStorage(clock)
    const pricer = createPricer({ manifest, usage: { categories: [llm({ payer: "x-acme:sponsor" })] } })
    const engine = createPreflight({ manifest, storage, clock, pricer, directory, strategies: { "x-acme:sponsor": async () => ({ ok: true, payerId: "solo", path: ["user", "solo"] }) } })
    await storage.commit("solo", [mint("solo", 10_000)])
    expect(await engine.preflight(ev())).toMatchObject({ ok: true, payerId: "solo" })
  })
  it("an unknown account is a refusal, not a pass", async () => {
    const s = await setup({ categories: [llm()] })
    expect(await s.engine.preflight(ev({ accountId: "ghost" }))).toMatchObject({ ok: false, reason: "no_payer" })
  })
  it("an event with no price fails closed (never free by accident)", async () => {
    const s = await setup({ categories: [llm()] })
    expect(await s.engine.preflight(ev({ providerCost: undefined }))).toMatchObject({ ok: false, reason: "unpriced" })
    expect(await s.engine.preflight(ev({ kind: "image" }))).toMatchObject({ ok: false, reason: "unpriced" })
  })

  describe("the check is per category (spendable or balance or none)", () => {
    const withHold = async (preflight: "balance" | "spendable" | "none" | undefined) => {
      const s = await setup({ categories: [llm(preflight ? { preflight } : {})] })
      await s.storage.commit("org", [mint("org", 10_000, { lotId: "L" })])
      // 6 000 of the 10 000 is held: owned 10 000, spendable 4 000.
      await s.storage.commit("org", [{ id: "res", accountId: "org", kind: "reserve", asset, partitionId: part, restriction: [], amount: 6_000, lotId: "L", correlationId: "h", occurredAt: T0 } as WalletEvent])
      return s
    }
    it("`balance` counts what is held as owned", async () => {
      expect(await (await withHold("balance")).engine.preflight(ev())).toMatchObject({ ok: true, check: "balance" })
    })
    it("`spendable` removes what is held", async () => {
      expect(await (await withHold("spendable")).engine.preflight(ev())).toMatchObject({ ok: false, reason: "cannot_pay", check: "spendable" })
    })
    it("`none` skips the balance check but still prices and resolves the payer", async () => {
      expect(await (await withHold("none")).engine.preflight(ev())).toMatchObject({ ok: true, check: "none", payerId: "org", minor: 10_000 })
    })
    it("an absent field follows the manifest's affordability (spendable here), then `defaults.preflight`", async () => {
      expect(await (await withHold(undefined)).engine.preflight(ev())).toMatchObject({ ok: false, check: "spendable" })
      const s = await setup({ defaults: { preflight: "balance" }, categories: [llm()] })
      await s.storage.commit("org", [mint("org", 10_000)])
      expect(await s.engine.preflight(ev())).toMatchObject({ ok: true, check: "balance" })
    })
  })

  it("an estimate can replace the priced amount (a hold wants the worst case)", async () => {
    const s = await setup({ categories: [llm()] })
    await s.storage.commit("org", [mint("org", 20_000)])
    expect(await s.engine.preflight(ev(), { minor: 25_000 })).toMatchObject({ ok: false, reason: "cannot_pay", minor: 25_000 })
    expect(await s.engine.preflight(ev(), { minor: 20_000 })).toMatchObject({ ok: true, minor: 20_000 })
    expect(await s.engine.preflight(ev(), { minor: -1 })).toMatchObject({ ok: false, reason: "invalid_amount" })
  })
  it("writes nothing to the journal", async () => {
    const s = await setup({ categories: [llm()] })
    await s.storage.commit("org", [mint("org", 10_000)])
    const before = (await s.storage.loadEvents("org")).length
    await s.engine.preflight(ev())
    expect((await s.storage.loadEvents("org")).length).toBe(before)
  })
})

describe("canPay accepts a per-call mode", () => {
  it("overrides the manifest's affordability", async () => {
    const clock = new ManualClock(T0)
    const storage = new InMemoryStorage(clock)
    await storage.commit("org", [mint("org", 10_000, { lotId: "L" })])
    await storage.commit("org", [{ id: "res", accountId: "org", kind: "reserve", asset, partitionId: part, restriction: [], amount: 6_000, lotId: "L", correlationId: "h", occurredAt: T0 } as WalletEvent])
    expect(await canPay(manifest, storage, "org", 10_000, T0)).toBe(false) // manifest says spendable
    expect(await canPay(manifest, storage, "org", 10_000, T0, "balance")).toBe(true)
  })
})

describe("the usage section parses preflight and payer", () => {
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
    - { id: llm, match: { kind: llm }, cost: { source: measured }, preflight: spendable, payer: self }
accounts: { kinds: [user], hierarchy: { maxDepth: 0, funding: [] } }
payer: { strategy: self, owner: [userId] }
rails: []
---
`
  it("reads both fields", () => {
    const m = loadBillingManifest(base, { strategies: [] })
    expect(m.usage?.categories[0]).toMatchObject({ preflight: "spendable", payer: "self" })
  })
  it("refuses an unknown preflight mode", () => {
    expect(() => loadBillingManifest(base.replace("preflight: spendable", "preflight: maybe"), { strategies: [] })).toThrow()
  })
  it("refuses a vendor payer strategy the host did not register", () => {
    expect(() => loadBillingManifest(base.replace("payer: self }", "payer: x-acme:sponsor }"), { strategies: [] })).toThrow(/unknown vendor strategy/)
    expect(() => loadBillingManifest(base.replace("payer: self }", "payer: x-acme:sponsor }"), { strategies: ["x-acme:sponsor"] })).not.toThrow()
  })
  it("refuses a category payer that is not a strategy name", () => {
    expect(() => loadBillingManifest(base.replace("payer: self }", "payer: somebody }"), { strategies: [] })).toThrow()
  })
})
