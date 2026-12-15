import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { loadBillingManifest, parseBillingManifest } from "../manifest/index.js"
import { defineBillingManifest } from "../define-billing-manifest.js"
import { convertMinor } from "../model.js"
import { entryRatio } from "../rate.js"
import { handleRailFact, webhookStatus } from "../webhook.js"
import type { BillingDeps, FrozenQuote, QuoteSource } from "../ports.js"
import type { PaymentFact } from "../settlement.js"
import { InMemoryBillingState, InMemoryStorage, ManualClock } from "../testing/index.js"
import { REFERENCE_MANIFEST } from "../testing/reference-manifest.js"

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const opts = { strategies: [] as string[] }
const load = (fxRates?: Record<string, unknown>, src = REFERENCE_MANIFEST) => loadBillingManifest(src, { ...opts, ...(fxRates ? { fxRates: fxRates as Record<string, string> } : {}) })
const NOFX = REFERENCE_MANIFEST.replace("fx: { EUR: 1.18 }\n", "")

describe("BILL-RATES-HOST-FX (E4)", () => {
  it("an fxRates key is normalised, a string with trailing zeros is canonical", () => {
    const h = load({ eur: "1.180" })
    expect(h.derived.rates.get("EUR")).toBe("1.18")
    expect(entryRatio(h, "EUR")).toBe(118)
  })
  it("a JavaScript number rate is rejected whatever its value", () => {
    expect(() => load({ EUR: 1.18 })).toThrow(/decimal string/)
    expect(() => load({ EUR: 2 })).toThrow(/decimal string/)
  })
  it("absent, undefined, null, empty, NaN, Infinity, zero, negative are rejected", () => {
    for (const bad of [undefined, null, "", "NaN", "Infinity", "0", "0.0", "-1", "1e3", " 1.18"]) {
      expect(() => load({ EUR: bad }), String(bad)).toThrow(/fxRates\.EUR/)
    }
  })
  it("two keys colliding after normalisation are rejected", () => {
    expect(() => load({ eur: "1.18", EUR: "1.2" })).toThrow(/collides/)
  })
  it("a key equal to the anchor currency is rejected", () => {
    expect(() => load({ USD: "1" })).toThrow(/anchor/)
  })
  it("a key used by nothing is rejected", () => {
    expect(() => load({ GBP: "1.3" })).toThrow(/used by no offer/)
  })
  it("a key absent from fx but used by an offer is accepted (rule 21 reads the resolved fx)", () => {
    expect(() => load(undefined, NOFX)).toThrow(/EUR/)
    const h = load({ EUR: "1.18" }, NOFX)
    expect(entryRatio(h, "EUR")).toBe(118)
  })
  it("fxRates overrides fx", () => {
    const h = load({ EUR: "1.5" })
    expect(entryRatio(h, "EUR")).toBe(150)
  })
  it("ratesDigest is the SHA-256 of the JCS of the canonical rates, and one value has one digest", () => {
    const a = load({ EUR: "1.180" })
    const b = load({ EUR: "1.18" })
    expect(a.ratesDigest).toBe(b.ratesDigest)
    expect(a.ratesDigest).toBe(createHash("sha256").update('{"EUR":"1.18"}').digest("hex"))
    expect(load({ EUR: "1.5" }).ratesDigest).not.toBe(a.ratesDigest)
  })
  it("a leading zero is accepted and canonicalised", () => {
    expect(load({ EUR: "01.5" }).derived.rates.get("EUR")).toBe("1.5")
  })
  it("a 21 digit rate is carried as text: no float truncation in the ratio, the rates or the digest", () => {
    const rate = "1.18000000000000000001"
    const h = load({ EUR: rate })
    expect(h.derived.rates.get("EUR")).toBe(rate)
    expect(h.derived.conversions.get("eur-to-credits")!.ratioDecimal).toBe("118.000000000000000001")
    expect(h.ratesDigest).toBe(createHash("sha256").update(`{"EUR":"${rate}"}`).digest("hex"))
    expect(h.ratesDigest).not.toBe(load({ EUR: "1.18" }).ratesDigest)
  })
  it("E4: a high-precision fx and creditsPerUnit read from the YAML file source text stay exact", () => {
    const src = REFERENCE_MANIFEST
      .replace("anchor: { currency: USD, creditsPerUnit: 100 }", 'anchor: { currency: USD, creditsPerUnit: "100.000000000000000001" }')
      .replace("fx: { EUR: 1.18 }", 'fx: { EUR: "1.18" }')
    const h = loadBillingManifest(src, { strategies: [] })
    expect(h.derived.conversions.get("eur-to-credits")!.ratioDecimal).toBe("118.00000000000000000118")
    expect(h.derived.rates.get("EUR")).toBe("1.18")
    expect(h.derived.creditsPerUnit).toBe("100.000000000000000001")
  })
  it("the handle's fx is frozen", () => {
    expect(Object.isFrozen(load({ EUR: "1.18" }).fx)).toBe(true)
  })
})

describe("BILL-RATES-ROUND (E7)", () => {
  it("rates are exact decimals: 118.0000000001 and 118 differ where the exact product differs", () => {
    expect(convertMinor(10_000_000_000, 118, 2, 2)).toBe(1_180_000_000_000)
    expect(convertMinor(10_000_000_000, 118.0000000001, 2, 2)).toBe(1_180_000_000_001)
  })
  it("a derived ratio is not rounded to nine decimals", () => {
    expect(entryRatio(load({ EUR: "1.180000000001" }), "EUR")).toBe(118.0000000001)
  })
  it("a payment above the safe integer range is refused and owed (rule 4), not thrown inside the unit", async () => {
    const w = world()
    const big = await handleRailFact(w.deps, fact({ offerId: "top-up", amountMinor: 2 ** 53 }))
    expect(big.type === "payment" && big.outcome).toMatchObject({ status: "refused", owedMinor: 2 ** 53, reason: expect.stringMatching(/safe integer/) })
    expect(minted(await handleRailFact(w.deps, fact({ movement: "fake:pi_ok" })))).toBe(AT_CURRENT)
  })
  it("a non integer or an unsafe amount is refused, not rounded", () => {
    expect(() => convertMinor(1.5, 118, 2, 2)).toThrow()
    expect(() => convertMinor(2 ** 53, 118, 2, 2)).toThrow()
    expect(() => convertMinor(Number.MAX_SAFE_INTEGER, 118, 2, 2)).toThrow(/safe integer/)
  })
  it("one floor on the exact result, no epsilon rounding up", () => {
    expect(convertMinor(1, 0.9999999999999, 0, 0)).toBe(0)
  })
})

function world(version = "1.0.0", quotes?: QuoteSource) {
  const clock = new ManualClock(T0)
  const storage = new InMemoryStorage(clock)
  const state = new InMemoryBillingState()
  const manifest = load(undefined, REFERENCE_MANIFEST.replace("version: 1.0.0", `version: ${version}`))
  const deps: BillingDeps = { manifest, storage, clock, state, ...(quotes ? { quotes } : {}) }
  return { deps, clock }
}
const fact = (over: Partial<PaymentFact> = {}): PaymentFact => ({ type: "payment", movement: "fake:pi_q", rail: "fake", offerId: "pack-20", owner: { orgId: "acme" }, amountMinor: 2000, taxMinor: 0, currency: "EUR", paidAt: T0, ...over })
const quote = (over: Partial<FrozenQuote> = {}): FrozenQuote => ({ movement: "fake:pi_q", currency: "EUR", rate: "1.5", manifestVersion: "1.0.0", expiresAt: T0 + 60_000, ...over })
const minted = (out: Awaited<ReturnType<typeof handleRailFact>>) =>
  out.type === "payment" && out.outcome.status === "applied" ? out.outcome.events.find(e => e.id.endsWith(":cin"))?.amount : undefined
const AT_CURRENT = 236_000 // 20 EUR x 118 credits, 2 decimals
const AT_QUOTE = 300_000 // 20 EUR x 150 credits

describe("billing decimal peg (E4)", () => {
  it("a non-terminating reciprocal is rounded half-up, not truncated", () => {
    const src = REFERENCE_MANIFEST.replace("creditsPerUnit: 100", 'creditsPerUnit: "3"')
    const handle = loadBillingManifest(src)
    const m = handle.derived.assets.get("REF_CREDITS")!
    expect(m.peg).toEqual({ vs: "USD", source: "fixed:0.333333333333333333" })
  })

  it("half-up increment: guard digit >= 5 rounds the 18th digit up (1/6, 1/7)", () => {
    const six = loadBillingManifest(REFERENCE_MANIFEST.replace("creditsPerUnit: 100", 'creditsPerUnit: "6"'))
    expect(six.derived.assets.get("REF_CREDITS")!.peg).toEqual({ vs: "USD", source: "fixed:0.166666666666666667" })
    const seven = loadBillingManifest(REFERENCE_MANIFEST.replace("creditsPerUnit: 100", 'creditsPerUnit: "7"'))
    expect(seven.derived.assets.get("REF_CREDITS")!.peg).toEqual({ vs: "USD", source: "fixed:0.142857142857142857" })
  })

  it("parseBillingManifest rejects a bad YAML creditsPerUnit scalar", () => {
    const src = REFERENCE_MANIFEST.replace("creditsPerUnit: 100", 'creditsPerUnit: "nope"')
    expect(() => parseBillingManifest(src)).toThrow(/creditsPerUnit/)
    const exp = REFERENCE_MANIFEST.replace("creditsPerUnit: 100", "creditsPerUnit: 1e2")
    expect(() => parseBillingManifest(exp)).toThrow(/creditsPerUnit/)
  })

  it("raw scalars: quoted keys/values, multi-line flow, comments and block style", () => {
    const flow = REFERENCE_MANIFEST.replace('anchor: { currency: USD, creditsPerUnit: 100 }', 'anchor: {\n  currency: USD, # anchor\n  creditsPerUnit: "100"\n}')
      .replace("fx: { EUR: 1.18 }", 'fx: {\n  "EUR": "1.18" # peg\n}')
    expect(parseBillingManifest(flow).frontmatter.anchor.creditsPerUnit).toBe("100")
    expect(parseBillingManifest(flow).frontmatter.fx).toEqual({ EUR: "1.18" })
    const block = REFERENCE_MANIFEST.replace('anchor: { currency: USD, creditsPerUnit: 100 }', "anchor:\n  currency: USD\n  creditsPerUnit: 100 # exact text\n").replace("fx: { EUR: 1.18 }", "fx:\n  EUR: 1.18\n")
    expect(parseBillingManifest(block).frontmatter.fx).toEqual({ EUR: "1.18" })
  })

  it("deriveManifest rejects an invalid creditsPerUnit cleanly (no crash)", () => {
    const doc = parseBillingManifest(REFERENCE_MANIFEST).frontmatter as any
    doc.anchor.creditsPerUnit = "nope"
    expect(() => defineBillingManifest(doc)).toThrow(/creditsPerUnit/)
  })
})

describe("BILL-RATES-QUOTE (E5)", () => {
  const run = async (q: FrozenQuote | null | undefined, f = fact(), version = "1.0.0") => {
    const w = world(version, { get: () => q })
    return handleRailFact(w.deps, f)
  }
  it("a fact strictly before expiresAt converts at the quoted rate", async () => {
    expect(minted(await run(quote()))).toBe(AT_QUOTE)
  })
  it("at or after expiresAt converts at the current rate", async () => {
    expect(minted(await run(quote())), "valid control").toBe(AT_QUOTE)
    expect(minted(await run(quote({ expiresAt: T0 }))), "at").toBe(AT_CURRENT)
    expect(minted(await run(quote({ expiresAt: T0 - 1 }))), "after").toBe(AT_CURRENT)
  })
  it("a quote for the anchor currency is ignored: fx[anchor] is 1", async () => {
    const usd = fact({ offerId: "pack-usd", amountMinor: 1000, currency: "USD" })
    expect(minted(await run(quote({ currency: "USD", rate: "2" }), usd))).toBe(minted(await run(undefined, usd)))
    expect(minted(await run(quote(), fact()))).toBe(AT_QUOTE)
  })
  it("the instant is the host clock, not the rail timestamp", async () => {
    expect(minted(await run(quote(), fact({ paidAt: T0 + 10 * 60_000 })))).toBe(AT_QUOTE)
  })
  it("another currency, movement, manifestVersion or an invalid rate is ignored", async () => {
    expect(minted(await run(quote())), "valid control").toBe(AT_QUOTE)
    expect(minted(await run(quote({ currency: "USD" })))).toBe(AT_CURRENT)
    expect(minted(await run(quote({ movement: "fake:other" })))).toBe(AT_CURRENT)
    expect(minted(await run(quote({ manifestVersion: "0.9.0" })))).toBe(AT_CURRENT)
    for (const rate of ["", "0", "-1", "NaN", "1e2", 1.5 as unknown as string]) expect(minted(await run(quote({ rate }))), String(rate)).toBe(AT_CURRENT)
  })
  it("a deployment that bumps the version invalidates the quote still open", async () => {
    expect(minted(await run(quote(), fact(), "1.0.0")), "same version control").toBe(AT_QUOTE)
    expect(minted(await run(quote(), fact(), "1.0.1"))).toBe(AT_CURRENT)
  })
  it("a get that returns nothing applies the current rates; an async get is awaited", async () => {
    expect(minted(await run(undefined))).toBe(AT_CURRENT)
    const w = world("1.0.0", { get: async () => quote() })
    expect(minted(await handleRailFact(w.deps, fact()))).toBe(AT_QUOTE)
  })
  it("a get that throws, rejects or times out is uncertain, writes nothing and answers non-2xx; the redelivery converges", async () => {
    const cases: QuoteSource[] = [
      { get: () => { throw new Error("down") } },
      { get: async () => { throw new Error("down") } },
      { get: () => new Promise<never>(() => undefined), timeoutMs: 20 },
    ]
    for (const q of cases) {
      const w = world("1.0.0", q)
      const out = await handleRailFact(w.deps, fact())
      expect(out.type === "payment" && out.outcome).toMatchObject({ status: "uncertain", reason: "quote_unavailable" })
      expect(webhookStatus(out)).toBeGreaterThanOrEqual(500)
      expect(await w.deps.storage.loadEvents("acme")).toHaveLength(0)
      const healed: BillingDeps = { ...w.deps, quotes: { get: () => quote() } }
      expect(minted(await handleRailFact(healed, fact()))).toBe(AT_QUOTE)
    }
  })
  it("an incomplete fact then the complete one converts once, with the quote read at the complete fact", async () => {
    let calls = 0
    const w = world("1.0.0", { get: () => { calls++; return quote() } })
    const first = await handleRailFact(w.deps, fact({ offerId: "" }))
    expect(first.type === "payment" && first.outcome.status).toBe("refused")
    expect(calls).toBe(0)
    expect(minted(await handleRailFact(w.deps, fact()))).toBe(AT_QUOTE)
    expect(calls).toBe(1)
  })
  it("a replay writes once, at the same rate, and does not ask the registry again", async () => {
    let calls = 0
    const w = world("1.0.0", { get: () => { calls++; return quote() } })
    await handleRailFact(w.deps, fact())
    const again = await handleRailFact(w.deps, fact())
    expect(again.type === "payment" && again.outcome.status).toBe("replayed")
    expect((await w.deps.storage.loadEvents("acme")).filter(e => e.id.endsWith(":cin"))).toHaveLength(1)
    expect(calls).toBe(1)
  })
  it("a host without a registry converts at the rate in force", async () => {
    const w = world()
    expect(minted(await handleRailFact(world("1.0.0", { get: () => quote() }).deps, fact())), "registry control").toBe(AT_QUOTE)
    expect(minted(await handleRailFact(w.deps, fact()))).toBe(AT_CURRENT)
  })
  it("the engine never refuses a payment for a bad quote", async () => {
    const out = await run(quote({ currency: "USD", rate: "x" }))
    expect(out.type === "payment" && out.outcome.status).toBe("applied")
    expect(minted(out)).toBe(AT_CURRENT)
    expect(minted(await run(quote())), "valid control").toBe(AT_QUOTE)
  })
})
