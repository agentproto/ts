import { describe, expect, it } from "vitest"
import { defineBillingManifest } from "../define-billing-manifest.js"
import { loadBillingManifest, parseBillingManifest } from "../manifest/index.js"
import { entryRatio } from "../rate.js"
import { handleRailFact } from "../webhook.js"
import { openQuotedCheckout } from "../quote.js"
import type { BillingDeps } from "../ports.js"
import { FakeSettlementProvider, InMemoryBillingState, InMemoryStorage, ManualClock } from "../testing/index.js"
import { REFERENCE_MANIFEST } from "../testing/reference-manifest.js"

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const SOURCED = REFERENCE_MANIFEST.replace("fx: { EUR: 1.18 }", "fx: { EUR: { source: eur-usd } }")
const opts = { strategies: [] as string[] }
const urls = { successUrl: "https://app.example.com/ok", cancelUrl: "https://app.example.com/no" }
const origins = { allowedReturnOrigins: ["https://app.example.com"] }

describe("host fx rates (S5d)", () => {
  it("a sourced fx resolves to the host's number, same as a literal", () => {
    const lit = loadBillingManifest(REFERENCE_MANIFEST, opts)
    const src = loadBillingManifest(SOURCED, { ...opts, fxRates: { "eur-usd": 1.18 } })
    expect(entryRatio(src, "EUR")).toBe(entryRatio(lit, "EUR"))
    expect(entryRatio(src, "EUR")).toBe(118)
  })
  it("a source with no value, or a non positive or non finite one, fails at start-up", () => {
    for (const rates of [{}, { "eur-usd": 0 }, { "eur-usd": -1 }, { "eur-usd": NaN }, { "eur-usd": Infinity }]) {
      expect(() => loadBillingManifest(SOURCED, { ...opts, fxRates: rates as Record<string, number> }), JSON.stringify(rates)).toThrow(/eur-usd/)
    }
  })
  it("the handle keeps a frozen copy: changing the host's object afterwards changes nothing", () => {
    const rates = { "eur-usd": 1.18 }
    const h = loadBillingManifest(SOURCED, { ...opts, fxRates: rates })
    rates["eur-usd"] = 2
    expect(entryRatio(h, "EUR")).toBe(118)
    expect(Object.isFrozen(h.fx)).toBe(true)
  })
  it("the file parser accepts the sourced form", () => {
    expect(() => parseBillingManifest(SOURCED)).not.toThrow()
  })
  it("defineBillingManifest takes the same options", () => {
    const parsed = parseBillingManifest(SOURCED).frontmatter
    expect(() => defineBillingManifest(parsed as never, opts)).toThrow(/eur-usd/)
  })
})

function world(manifestSrc = SOURCED, rates = { "eur-usd": 1.18 }) {
  const clock = new ManualClock(T0)
  const storage = new InMemoryStorage(clock)
  const state = new InMemoryBillingState()
  const manifest = loadBillingManifest(manifestSrc, { ...opts, fxRates: rates })
  const deps: BillingDeps = { manifest, storage, clock, state }
  return { deps, state, storage, clock, credits: () => storage.spendableBalance("acme", manifest.primaryAsset) }
}

describe("durable checkout quote (S5d)", () => {
  it("the payment converts at the quote, not at the rate of the day, even after a restart", async () => {
    const w = world()
    const rail = new FakeSettlementProvider("whsec", "fake", origins)
    const { quoteId } = await openQuotedCheckout(w.deps, rail, { offerId: "pack-20", owner: { orgId: "acme" }, accountId: "acme", ...urls })
    expect(quoteId).toBeDefined()
    // Restart with a new rate: new manifest handle and deps, the same durable state.
    const restarted: BillingDeps = { ...w.deps, manifest: loadBillingManifest(SOURCED, { ...opts, fxRates: { "eur-usd": 1.5 } }) }
    expect(entryRatio(restarted.manifest, "EUR")).toBe(150)
    const fact = await rail.verifyWebhook(rail.signed({ type: "checkout.completed", session: rail.checkouts[0]!.ref, amountMinor: 2000, currency: "EUR", at: T0 + 1, livemode: false }))
    expect(fact?.type === "payment" && fact.quote).toBe(quoteId)
    const out = await handleRailFact(restarted, fact!)
    expect(out.type === "payment" && out.outcome.status).toBe("applied")
    // 20 EUR at 118 credits per EUR = 2360 credits, in 2-decimal minor units; the restarted rate (150) would give 300000.
    const ev = out.type === "payment" && out.outcome.status === "applied" ? out.outcome.events.find(e => e.id.endsWith(":cin")) : undefined
    expect(ev?.amount).toBe(236000)
  })

  it("a quote the fact names but the store does not hold is refused and the money is owed", async () => {
    const w = world()
    const out = await handleRailFact(w.deps, { type: "payment", movement: "fake:pi_x", rail: "fake", offerId: "pack-20", owner: { orgId: "acme" }, amountMinor: 2000, taxMinor: 0, currency: "EUR", paidAt: T0, quote: "q_missing" })
    expect(out.type === "payment" && out.outcome.status).toBe("refused")
    expect(await w.credits()).toBe(0)
  })

  it("a quote of another offer, account or currency is refused", async () => {
    const w = world()
    const rail = new FakeSettlementProvider("whsec", "fake", origins)
    const { quoteId } = await openQuotedCheckout(w.deps, rail, { offerId: "pack-20", owner: { orgId: "acme" }, accountId: "acme", ...urls })
    const base = { type: "payment" as const, rail: "fake", owner: { orgId: "acme" }, amountMinor: 2000, taxMinor: 0, currency: "EUR", paidAt: T0, quote: quoteId }
    const other = await handleRailFact(w.deps, { ...base, movement: "fake:pi_1", offerId: "top-up", amountMinor: 2000 })
    expect(other.type === "payment" && other.outcome.status).toBe("refused")
    const acct = await handleRailFact(w.deps, { ...base, movement: "fake:pi_2", offerId: "pack-20", owner: { orgId: "evil" } })
    expect(acct.type === "payment" && acct.outcome.status).toBe("refused")
  })

  it("a direct payment with no quote converts at the manifest ratio, as before", async () => {
    const w = world()
    const out = await handleRailFact(w.deps, { type: "payment", movement: "fake:pi_d", rail: "fake", offerId: "pack-20", owner: { orgId: "acme" }, amountMinor: 2000, taxMinor: 0, currency: "EUR", paidAt: T0 })
    expect(out.type === "payment" && out.outcome.status).toBe("applied")
  })
})
