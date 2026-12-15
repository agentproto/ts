/**
 * K2: the `overdraft` field of the manifest (AIP-74 O8), the resolution of an
 * account's limit, and the compensation of a debt by the payment that lands
 * credits (O3, BILL-OVERDRAFT-ENTRIES for the payment entry, -REPAY-EXPIRY and
 * -HOLD-RECHARGE-RELEASE for the cases around it).
 * O3 follow-up (#3003): compensation is wired in every entry path that lands
 * owned credits (renewal/include, grant/top-up, transfer destination, give-back,
 * hold capture settle) in the same commit.
 */
import { fold, type WalletEvent } from "@agentproto/wallet"
import { describe, expect, it } from "vitest"
import { canonicalAssetRef, hasFiatForm } from "../model.js"
import { STRATEGIES, manifestProblems, activeFeatures, applyPayment, debtLotId, resolveLimit, accountLimit, planCompensation, spendCapacity, loadBillingManifestForTest, type PaymentFact } from "./cases-kit.js"
import { InMemoryBillingState, InMemoryStorage, ManualClock, MemoryOverdraftStore } from "../testing/index.js"

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const CREDITS = "DEMO_CREDITS"
const withOverdraft = (block: string) => (src: string) => src.replace("primaryAsset: DEMO_CREDITS\n", `primaryAsset: DEMO_CREDITS\n${block}\n`)
const demo = (edit?: (s: string) => string) => loadBillingManifestForTest("demo", edit)

describe("the overdraft field of the manifest", () => {
  it("is optional and per asset, at the application and the offer tier: an integer or the word unlimited, aip:// refs normalised", () => {
    const m = demo(s =>
      withOverdraft("overdraft:\n  limits: { aip://49/DEMO_CREDITS: unlimited }")(s).replace(
        "  - { id: credits_2400, price:",
        "  - { id: credits_2400, overdraft: { limits: { DEMO_CREDITS: 0 } }, price:",
      ),
    )
    expect(m.overdraft).toEqual({ limits: { DEMO_CREDITS: "unlimited" } })
    expect(m.derived.offers.get("credits_2400")?.overdraft).toEqual({ limits: { DEMO_CREDITS: 0 } })
    expect(demo().overdraft).toBeUndefined()
    expect(demo(withOverdraft("overdraft:\n  limits: {}")).overdraft).toEqual({ limits: {} })
    expect(demo(withOverdraft(`overdraft:\n  limits: { DEMO_CREDITS: ${Number.MAX_SAFE_INTEGER} }`)).overdraft?.limits.DEMO_CREDITS).toBe(Number.MAX_SAFE_INTEGER)
  })
  // BILL-OVERDRAFT-FALLBACK (f): the parser rejects an undeclared asset, `Unlimited`, `null`, -1, 1.5, and EUR with aip://49/EUR in one map.
  it.each([
    ["an undeclared asset", "overdraft:\n  limits: { NOPE_CREDITS: 100 }", /unknown asset 'NOPE_CREDITS'/],
    ["Unlimited", "overdraft:\n  limits: { DEMO_CREDITS: Unlimited }", /overdraft/],
    ["null", "overdraft:\n  limits: { DEMO_CREDITS: null }", /overdraft/],
    ["a negative limit", "overdraft:\n  limits: { DEMO_CREDITS: -1 }", /overdraft/],
    ["a fractional limit", "overdraft:\n  limits: { DEMO_CREDITS: 1.5 }", /overdraft/],
    ["a limit past the largest safe integer", `overdraft:\n  limits: { DEMO_CREDITS: ${Number.MAX_SAFE_INTEGER + 2} }`, /overdraft/],
    ["a string that is not the word", "overdraft:\n  limits: { DEMO_CREDITS: lots }", /overdraft/],
    ["an unknown key", "overdraft:\n  limits: { DEMO_CREDITS: 1 }\n  floor: 3", /overdraft/],
    ["DEMO_CREDITS and aip://49/DEMO_CREDITS in one map (rule 22)", "overdraft:\n  limits: { DEMO_CREDITS: 10, aip://49/DEMO_CREDITS: 20 }", /two limits name 'DEMO_CREDITS'/],
  ])("refuses %s", (_n, block, err) => {
    expect(() => demo(withOverdraft(block))).toThrow(err)
  })
  it("refuses an undeclared asset, a null and a collision in an offer tier", () => {
    const withOffer = (limits: string) => demo(s => s.replace("  - { id: credits_2400, price:", `  - { id: credits_2400, overdraft: { limits: ${limits} }, price:`))
    expect(() => withOffer("{ NOPE: 1 }")).toThrow(/offers\.credits_2400\.overdraft: unknown asset/)
    expect(() => withOffer("{ DEMO_CREDITS: null }")).toThrow(/overdraft/)
    expect(() => withOffer("{ DEMO_CREDITS: 1, aip://49/DEMO_CREDITS: 2 }")).toThrow(/offers\.credits_2400\.overdraft: two limits name 'DEMO_CREDITS'/)
  })
})

/** AIP-74 rule 22 as amended by agentproto#216: ONE case (ASCII), one pattern, case never tells two assets apart. */
describe("rule 22: the one normalisation of an asset ref", () => {
  it.each([
    ["APP_CREDITS", "APP_CREDITS"], ["app_credits", "APP_CREDITS"], ["aip://49/app_credits", "APP_CREDITS"], ["aip://49/EUR", "EUR"],
    ["APP_CREDITS2", "APP_CREDITS2"], ["APP_CREDITS_2", "APP_CREDITS_2"], ["3M", "3M"], ["XP", "XP"], ["G3M", "G3M"], ["A".repeat(80), "A".repeat(80)],
  ])("%s normalises to %s", (ref, out) => expect(canonicalAssetRef(ref)).toBe(out))
  it.each([
    ["AIP://49/USD"], ["Aip://49/usd"], ["http://49/USD"], [""], ["A"], ["_APP"], ["APP-CREDITS"], ["APP:CREDITS"], ["APP/CREDITS"], ["APP_CREDITS\n"], [" APP"],
    ["A".repeat(81)], ["uſd"], ["ıd"], ["ßx"], ["ﬁx"], ["ÀPP"], ["ＡＰＰ"], ["aip://49/"], ["aip://49/aip://49/USD"],
  ])("%j is not an asset ref", ref => expect(canonicalAssetRef(ref)).toBeNull())
  it("the fiat form is exactly three letters A-Z on the normalised ASCII ref: XXX, usd, aip://49/usd are fiat; 3M, XP, G3M, APP_CREDITS, uſd, AIP://49/USD are not", () => {
    for (const r of ["EUR", "USD", "usd", "aip://49/usd", "XXX", "XAU", "xts"]) expect(hasFiatForm(r)).toBe(true)
    for (const r of ["3M", "XP", "G3M", "APP_CREDITS", "GEMS", "uſd", "AIP://49/USD", "", "US"]) expect(hasFiatForm(r)).toBe(false)
  })
  it("the TS path (manifestProblems) normalises an API input and refuses what the pattern refuses, in both tiers", () => {
    const m = demo()
    const problems = (limits: Record<string, number>) => manifestProblems({ ...m, overdraft: { limits } } as never, { strategies: STRATEGIES })
    // one asset in two spellings is a duplicate (rule 22); `app_credits` is accepted as an API input and is the same asset
    expect(problems({ app_credits: 1, DEMO_CREDITS: 2, demo_credits: 3 })).toContainEqual(expect.stringMatching(/two limits name 'DEMO_CREDITS'/))
    expect(problems({ "aip://49/demo_credits": 1, DEMO_CREDITS: 2 })).toContainEqual(expect.stringMatching(/two limits name 'DEMO_CREDITS'/))
    expect(problems({ demo_credits: 1 })).toEqual([])
    for (const key of ["AIP://49/DEMO_CREDITS", "uſd", "ÀPP", "DEMO-CREDITS", "D", "DEMO_CREDITS\n"]) {
      expect(problems({ [key]: 1 })).toContainEqual(expect.stringMatching(/is not an asset ref/))
    }
    expect(problems({ "uſd": 1 })).not.toContainEqual(expect.stringMatching(/fiat asset/))
    expect(problems({ NOPE_CREDITS: 1 })).toContainEqual(expect.stringMatching(/unknown asset/))
    for (const key of ["EUR", "USD", "usd", "aip://49/usd"]) expect(problems({ [key]: 1 })).toContainEqual(expect.stringMatching(/is a fiat asset/))
  })
  it("the TS path normalises DECLARED refs by the same rule: lower case, two spellings, double prefix, a declared usd", () => {
    const m = demo()
    const credits = (ref: string) => ({ ref, name: "x", symbol: "XXY", decimals: 0, standard: "internal", ruleSet: { settleOut: false, spendableOn: ["*"], convertEdges: [], transfer: "internal" } })
    const withAssets = (assets: unknown[], overdraft?: unknown) =>
      manifestProblems({ ...m, assets: [...m.assets, ...assets], ...(overdraft ? { overdraft } : {}) } as never, { strategies: STRATEGIES })
    // a declared `app_credits` is the asset APP_CREDITS: a limit on APP_CREDITS finds it
    expect(withAssets([credits("app_credits")], { limits: { APP_CREDITS: 1 } })).toEqual([])
    // two spellings declared: a duplicate
    expect(withAssets([credits("app_credits"), credits("APP_CREDITS")])).toContainEqual(expect.stringMatching(/'APP_CREDITS' is declared twice/))
    expect(withAssets([credits("aip://49/APP_CREDITS"), credits("APP_CREDITS")])).toContainEqual(expect.stringMatching(/declared twice/))
    // a double prefix, an upper-case scheme or a non ASCII ref is not a ref, reported as written
    for (const ref of ["aip://49/aip://49/XX", "AIP://49/XP", "ÀPP_X"]) {
      expect(withAssets([credits(ref)])).toContainEqual(expect.stringContaining(`assets.${ref}: not an asset ref`))
    }
    expect(withAssets([], { limits: { "aip://49/aip://49/XX": 1 } })).toContainEqual(expect.stringContaining("'aip://49/aip://49/XX' is not an asset ref"))
    // a declared lower-case `usd` is fiat: a limit on it is refused, and a non-fiat declaration of that form is refused
    expect(withAssets([{ ref: "usd" }], { limits: { usd: 1 } })).toContainEqual(expect.stringMatching(/is a fiat asset/))
    expect(withAssets([credits("gem")])).toContainEqual(expect.stringMatching(/assets\.GEM: an asset of standard internal has the fiat form/))
  })
  it("entryRatio and the fiat test read the same ASCII rule: uſd is not USD", async () => {
    const { entryRatio } = await import("../index.js")
    const { isFiatRef } = await import("../model.js")
    const m = demo()
    expect(entryRatio(m, "USD")).not.toBeNull()
    expect(entryRatio(m, "usd")).toEqual(entryRatio(m, "USD"))
    expect(entryRatio(m, "uſd")).toBeNull()
    expect(isFiatRef("usd")).toBe(true)
    expect(isFiatRef("uſd")).toBe(false)
  })
  it("a partition of a digit-led asset is a partition: 3M:promo", () => {
    const m = demo(s =>
      s
        .replace("assets:\n", `assets:\n  - { ref: 3M, name: Three M, symbol: TMM, decimals: 0, standard: internal, ruleSet: { settleOut: false, spendableOn: ["*"], convertEdges: [], transfer: internal }, partitions: [ { id: "3M:promo", asset: 3M, restriction: [] } ] }\n`)
        .replace("primaryAsset: DEMO_CREDITS\n", `primaryAsset: DEMO_CREDITS\nspendOrder: ["3M:promo"]\n`),
    )
    expect(m.spendOrder).toContain("3M:promo")
    expect(() => demo(s => s.replace("primaryAsset: DEMO_CREDITS\n", `primaryAsset: DEMO_CREDITS\nspendOrder: ["_M:promo"]\n`))).toThrow()
  })
  it("the file accepts upper-case refs only: app_credits and a non ASCII key are rejected by the shape", () => {
    expect(() => demo(withOverdraft("overdraft:\n  limits: { demo_credits: 1 }"))).toThrow(/overdraft/)
    expect(() => demo(withOverdraft("overdraft:\n  limits: { ÀPP: 1 }"))).toThrow(/overdraft/)
    expect(() => demo(withOverdraft("overdraft:\n  limits: { AIP://49/DEMO_CREDITS: 1 }"))).toThrow(/overdraft/)
  })
  it("credits named APP_CREDITS2, APP_CREDITS_2, 3M, XP, G3M take a limit", () => {
    for (const ref of ["APP_CREDITS2", "APP_CREDITS_2", "3M", "XP", "G3M"]) {
      const m = demo(s =>
        s
          .replace("assets:\n", `assets:\n  - { ref: ${ref}, name: ${ref}, symbol: XXY, decimals: 0, standard: internal, ruleSet: { settleOut: false, spendableOn: ["*"], convertEdges: [], transfer: internal } }\n`)
          .replace("primaryAsset: DEMO_CREDITS\n", `primaryAsset: DEMO_CREDITS\noverdraft:\n  limits: { ${ref}: 10 }\n`),
      )
      expect(m.overdraft?.limits[ref]).toBe(10)
    }
  })
  it("a declared asset whose ref fails the pattern is rejected, whatever its standard", () => {
    const declare = (ref: string) => (s: string) => s.replace("assets:\n", `assets:\n  - { ref: "${ref}", name: x, symbol: XXY, decimals: 0, standard: internal, ruleSet: { settleOut: false, spendableOn: ["*"], convertEdges: [], transfer: internal } }\n`)
    for (const ref of ["_BAD", "BAD-REF", "X", "app_credits", "ÀPP"]) expect(() => demo(declare(ref))).toThrow()
  })
})

/**
 * BILL-OVERDRAFT-FALLBACK (AIP-74, agentproto#214): `overdraft` names the asset, the account owns one lot of 100 and no
 * debt unless stated. The limit is resolved by `accountLimit` (account store, open periods, manifest tiers), the
 * capacity by O1 (`spendCapacity`), a spend passes when it is within the capacity.
 */
describe("BILL-OVERDRAFT-FALLBACK: the limit of an account falls back to 0, never to unbounded", () => {
  const UNL = "unlimited"
  const day = 86_400_000
  const OFFER_A = "credits_2400"
  const OFFER_B = "demo_go_month_eur"
  const manifest = (app: string | undefined, a: string | undefined, b?: string) =>
    demo(s => {
      let out = app === undefined ? s : withOverdraft(`overdraft:\n  limits: { DEMO_CREDITS: ${app} }`)(s)
      if (a !== undefined) out = out.replace(`  - { id: ${OFFER_A}, price:`, `  - { id: ${OFFER_A}, overdraft: { limits: { DEMO_CREDITS: ${a} } }, price:`)
      if (b !== undefined) out = out.replace(`  - id: ${OFFER_B}\n`, `  - id: ${OFFER_B}\n    overdraft: { limits: { DEMO_CREDITS: ${b} } }\n`)
      return out
    })
  const period = (offerId: string, over: Record<string, unknown> = {}) => ({ id: `p-${offerId}`, accountId: "u1", offerId, startAt: T0 - 30 * day, endAt: T0 + 30 * day, interval: "month" as const, graceMs: 0, status: "active" as const, given: [], features: [], ...over })
  async function limitOf(m: ReturnType<typeof manifest>, o: { account?: number | "unlimited" | "removed"; periods?: ReturnType<typeof period>[]; dispute?: boolean } = {}) {
    const state = new InMemoryBillingState()
    const overdraft = new MemoryOverdraftStore()
    for (const p of o.periods ?? []) await state.putPeriod(p)
    if (o.account === "removed") {
      await overdraft.appendAccountLimit("u1", CREDITS, { limit: 7, setAt: T0 - 1, setBy: "test" })
      await overdraft.appendAccountLimit("u1", CREDITS, { remove: true, setAt: T0, setBy: "test" })
    } else if (o.account !== undefined) await overdraft.appendAccountLimit("u1", CREDITS, { limit: o.account, setAt: T0, setBy: "test" })
    return accountLimit({ manifest: m, state, overdraft }, "u1", CREDITS, T0, o.dispute ? { disputeOpen: true } : {})
  }
  const passes = (spend: number, limit: number | "unlimited", debt = 0, owned = 100) => spend <= spendCapacity({ owned, limit, debt })

  it("(a) no tier holds a limit: a spend of 300 is refused (capacity 100); with no owned lot, a debt of 200 and the limit then removed, capacity 0, and a grant of 150 compensates 150 in the same write (debt 50)", async () => {
    const m = manifest(undefined, undefined)
    const limit = await limitOf(m)
    expect(limit).toBe(0)
    expect(spendCapacity({ owned: 100, limit })).toBe(100)
    expect(passes(300, limit)).toBe(false)
    // no limit at any tier any more (removed): the fallback is 0
    const state = new InMemoryBillingState()
    const removed = await accountLimit({ manifest: m, state }, "u1", CREDITS, T0)
    expect(spendCapacity({ owned: 0, limit: removed, debt: 200 })).toBe(0)
    const debt = debtLotId("u1", CREDITS)
    const journal = [
      { id: "d0", accountId: "u1", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:debt`, restriction: [], amount: 0, lotId: debt, floor: null, occurredAt: T0 - 1 },
      { id: "d1", accountId: "u1", kind: "burn", asset: CREDITS, partitionId: `${CREDITS}:debt`, restriction: [], amount: 200, lotId: debt, occurredAt: T0 - 1 },
    ] as WalletEvent[]
    const grant = [{ id: "g0", accountId: "u1", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:purchased`, restriction: [], amount: 150, lotId: "grant", occurredAt: T0 }] as WalletEvent[]
    const comp = planCompensation(journal, grant, "grant-1", "u1", T0)
    expect(comp.map(e => [e.kind, e.amount])).toEqual([["burn", 150], ["repay", 150]])
    const lots = fold([...journal, ...grant, ...comp], T0)
    expect(lots.find(l => l.id === debt)?.remaining).toBe(-50)
  })
  it("(b) account unlimited with an open offer at 500: a spend of 700 passes; two open offers, unlimited and 500: a spend of 700 is refused (capacity 600)", async () => {
    const m = manifest(undefined, "500")
    const l1 = await limitOf(m, { account: UNL, periods: [period(OFFER_A)] })
    expect(l1).toBe(UNL)
    expect(passes(700, l1)).toBe(true)
    const m2 = manifest(undefined, "500", UNL)
    const l2 = await limitOf(m2, { periods: [period(OFFER_A), period(OFFER_B)] })
    expect(l2).toBe(500)
    expect(spendCapacity({ owned: 100, limit: l2 })).toBe(600)
    expect(passes(700, l2)).toBe(false)
  })
  it("(c) an open offer at 0 over an application unlimited: a spend of 200 is refused (capacity 100, the 0 masks the unlimited below)", async () => {
    const l = await limitOf(manifest(UNL, "0"), { periods: [period(OFFER_A)] })
    expect(l).toBe(0)
    expect(spendCapacity({ owned: 100, limit: l })).toBe(100)
    expect(passes(200, l)).toBe(false)
  })
  it("(d) no account limit, an open offer at 50: a spend of 200 is refused (capacity 150); a closed offer at 500 under an application limit 20: 130 is refused (capacity 120); the same offer past_due inside its grace: 130 passes (capacity 600)", async () => {
    const l1 = await limitOf(manifest(undefined, "50"), { periods: [period(OFFER_A)] })
    expect(spendCapacity({ owned: 100, limit: l1 })).toBe(150)
    expect(passes(200, l1)).toBe(false)
    const m = manifest("20", "500")
    const closed = await limitOf(m, { periods: [period(OFFER_A, { status: "closed" })] })
    expect(spendCapacity({ owned: 100, limit: closed })).toBe(120)
    expect(passes(130, closed)).toBe(false)
    const graced = await limitOf(m, { periods: [period(OFFER_A, { status: "past_due", endAt: T0 - day, graceEndsAt: T0 + day })] })
    expect(spendCapacity({ owned: 100, limit: graced })).toBe(600)
    expect(passes(130, graced)).toBe(true)
    // rule 17: an active period past its end and past_due past its grace are not open either
    expect(await limitOf(m, { periods: [period(OFFER_A, { endAt: T0 - day })] })).toBe(20)
    expect(await limitOf(m, { periods: [period(OFFER_A, { status: "past_due", endAt: T0 - 3 * day, graceEndsAt: T0 - day })] })).toBe(20)
  })
  it("(e) application unlimited and an open offer at 500: a spend of 700 is refused (capacity 600)", async () => {
    const l = await limitOf(manifest(UNL, "500"), { periods: [period(OFFER_A)] })
    expect(l).toBe(500)
    expect(spendCapacity({ owned: 100, limit: l })).toBe(600)
    expect(passes(700, l)).toBe(false)
  })
  it("(g) no owned lot, a debt of 400, the account limit changed from unlimited to 300: capacity 0, the debt stands, no journal write; an open dispute makes an unlimited limit count as 0 (O12)", async () => {
    const m = manifest(undefined, undefined)
    const overdraft = new MemoryOverdraftStore()
    const state = new InMemoryBillingState()
    const storage = new InMemoryStorage(new ManualClock(T0))
    const deps = { manifest: m, state, overdraft }
    await overdraft.appendAccountLimit("u1", CREDITS, { limit: "unlimited", setAt: T0, setBy: "ops" })
    expect(await accountLimit(deps, "u1", CREDITS, T0)).toBe(UNL)
    expect(await accountLimit(deps, "u1", CREDITS, T0, { disputeOpen: true })).toBe(0)
    await overdraft.appendAccountLimit("u1", CREDITS, { limit: 300, setAt: T0 + 1, setBy: "ops" })
    const l = await accountLimit(deps, "u1", CREDITS, T0)
    expect(l).toBe(300)
    expect(spendCapacity({ owned: 0, limit: l, debt: 400 })).toBe(0)
    expect(await storage.loadEvents("u1")).toEqual([])
    expect((await overdraft.listAccountLimitHistory("u1", CREDITS)).map(e => e.limit)).toEqual(["unlimited", 300])
  })
  it("a removed account tier lets the walk continue below it, to the offer and the application tiers, then 0", async () => {
    const m = manifest("5000", "800")
    expect(await limitOf(m, { account: "removed", periods: [period(OFFER_A)] })).toBe(800)
    expect(await limitOf(m, { account: "removed" })).toBe(5000)
    expect(await limitOf(manifest(undefined, undefined), { account: "removed" })).toBe(0)
  })
  it("an open offer written unlimited overrides a bounded application tier: the first value walking down", async () => {
    const l = await limitOf(manifest("100", UNL), { periods: [period(OFFER_A)] })
    expect(l).toBe(UNL)
    expect(spendCapacity({ owned: 100, limit: l })).toBe(Infinity)
    expect(await limitOf(manifest("100", UNL), {})).toBe(100)
  })
  it("a period that has not started opens neither the offer tier nor loses a renewal's features: startAt is read by the tier, not by periodIsOpen", async () => {
    const m = manifest("20", "500")
    const future = period(OFFER_A, { startAt: T0 + 10 * day, endAt: T0 + 40 * day, features: ["pro"] })
    expect(await limitOf(m, { periods: [future] })).toBe(20)
    // A renewal is written at the payment, its predecessor closed as `renewed` at once, its start is the predecessor's end:
    // the features of the new period must hold from the payment (activeFeatures), so periodIsOpen cannot require startAt <= now.
    const state = new InMemoryBillingState()
    await state.putPeriod(period(OFFER_A, { id: "old", status: "closed", closedReason: "renewed", features: ["pro"] }))
    await state.putPeriod(future)
    const deps = { manifest: m, storage: new InMemoryStorage(new ManualClock(T0)), clock: new ManualClock(T0), state }
    expect(await activeFeatures(deps, "u1", T0)).toEqual(["pro"])
  })
  // AIP-74 rules 21 and 22 as amended by agentproto#215: a debt exists only on an internal asset, the fiat form is a test of form.
  it.each([["EUR"], ["USD"], ["usd"], ["aip://49/usd"], ["aip://49/EUR"], ["XXX"]])("refuses a limit on the fiat form %s (application tier)", key => {
    expect(() => demo(withOverdraft(`overdraft:\n  limits: { "${key}": 100 }`))).toThrow(/fiat|overdraft/)
  })
  it("refuses a limit on a fiat asset in an offer tier, and through the TS path (no zod) on the lower-case spellings too", () => {
    expect(() => demo(s => s.replace("  - { id: credits_2400, price:", "  - { id: credits_2400, overdraft: { limits: { EUR: 1 } }, price:"))).toThrow(/fiat asset/)
    const m = demo()
    for (const key of ["usd", "aip://49/usd", "EUR", "XXX"]) {
      expect(manifestProblems({ ...m, overdraft: { limits: { [key]: 5 } } } as never, { strategies: STRATEGIES })).toContainEqual(expect.stringMatching(/is a fiat asset/))
    }
  })
  it("accepts a limit on a non-fiat ref: APP_CREDITS-shaped, XP, G3M", () => {
    const ok = (ref: string) =>
      demo(s =>
        s
          .replace("assets:\n", `assets:\n  - { ref: ${ref}, name: ${ref}, symbol: ${ref.slice(0, 3)}, decimals: 0, standard: internal, ruleSet: { settleOut: false, spendableOn: ["*"], convertEdges: [], transfer: internal } }\n`)
          .replace("primaryAsset: DEMO_CREDITS\n", `primaryAsset: DEMO_CREDITS\noverdraft:\n  limits: { ${ref}: 10 }\n`),
      ).overdraft?.limits[ref]
    for (const ref of ["APP_CREDITS", "XP", "G3M"]) expect(ok(ref)).toBe(10)
  })
  it("refuses a declared non-fiat asset of fiat form (GEM, standard internal) and a declared iso4217 asset that is not of fiat form (EURO)", () => {
    const declare = (ref: string, standard: string) => (s: string) =>
      s.replace("assets:\n", `assets:\n  - { ref: ${ref}, name: ${ref}, symbol: ${ref.slice(0, 3)}, decimals: 2, standard: ${standard}, ruleSet: { settleOut: false, spendableOn: ["*"], convertEdges: [], transfer: internal } }\n`)
    expect(() => demo(declare("GEM", "internal"))).toThrow(/assets\.GEM: an asset of standard internal has the fiat form/)
    expect(() => demo(declare("EURO", "iso4217"))).toThrow(/assets\.EURO: an iso4217 asset must have the fiat form/)
  })
  it("O8: the account tier wins over every offer, an integer from the offers beats unlimited, a tier with no value passes to the next", async () => {
    const m = manifest("5000", "800", "300")
    expect(await limitOf(m, { account: 7, periods: [period(OFFER_A)] })).toBe(7)
    expect(await limitOf(m, { account: 0 })).toBe(0)
    expect(await limitOf(m, { periods: [period(OFFER_A), period(OFFER_B)] })).toBe(300)
    expect(await limitOf(m, { periods: [period(OFFER_A)] })).toBe(800)
    expect(await limitOf(m, {})).toBe(5000)
    // an open offer with no value for the asset takes no part
    expect(resolveLimit(manifest(undefined, "800"), CREDITS, { openOfferIds: [OFFER_A, "no-such-offer"] })).toBe(800)
  })
})

describe("O3: the payment that lands credits extinguishes the debt in the same commit", () => {
  function world() {
    const clock = new ManualClock(T0)
    const storage = new InMemoryStorage(clock)
    const state = new InMemoryBillingState()
    const manifest = demo()
    let n = 0
    const pay = (offerId: string, amountMinor: number, owner: string): PaymentFact => ({
      type: "payment", movement: `stripe:pi_k2_${++n}`, rail: "stripe", offerId, owner: { userId: owner }, amountMinor, taxMinor: 0, currency: "EUR", paidAt: clock.nowMs(),
    })
    // The debt lot, as the spend side opens it (O4): a mint of 0, null floor, no expiry, then drawn down.
    const debt = async (account: string, amount: number) => {
      const lot = debtLotId(account, CREDITS)
      const base = { accountId: account, asset: CREDITS, partitionId: `${CREDITS}:debt`, restriction: [] as string[], lotId: lot, occurredAt: T0 - 1 }
      await storage.commit(account, [
        { ...base, id: `${lot}:mint`, kind: "mint", amount: 0, floor: null },
        { ...base, id: `${lot}:draw`, kind: "burn", amount },
      ] as WalletEvent[])
    }
    const lots = async (account: string) => fold(await storage.loadEvents(account), clock.nowMs())
    return { deps: { manifest, storage, clock, state }, pay, debt, lots, storage, state }
  }

  it("burns the bought credits and repays the debt lot to 0, the bonus lot untouched, the payment link kept", async () => {
    const w = world()
    await w.debt("u1", 100_000)
    const f = w.pay("credits_2400", 2000, "u1")
    const out = await applyPayment(w.deps, f)
    expect(out.status).toBe("applied")
    const ls = await w.lots("u1")
    expect(ls.find(l => l.id === debtLotId("u1", CREDITS))?.remaining).toBe(0)
    expect(ls.find(l => l.partitionId === `${CREDITS}:purchased`)).toMatchObject({ original: 236_000, remaining: 136_000 })
    expect(ls.find(l => l.partitionId === `${CREDITS}:bonus`)).toMatchObject({ original: 47_200, remaining: 47_200 })
    const trace = (await w.storage.loadEvents("u1")).filter(e => (e as { cause?: string }).cause === f.movement)
    const comp = trace.filter(e => (e as { origin?: string }).origin === "compensation")
    expect(comp.map(e => [e.kind, e.amount])).toEqual([["burn", 100_000], ["repay", 100_000]])
    expect(await w.state.paymentAccount(f.movement)).toBe("u1")
  })
  it("a debt larger than the bought credits is paid down to what the payment brought: the bonus never compensates", async () => {
    const w = world()
    await w.debt("u1", 300_000)
    await applyPayment(w.deps, w.pay("credits_2400", 2000, "u1"))
    const ls = await w.lots("u1")
    expect(ls.find(l => l.id === debtLotId("u1", CREDITS))?.remaining).toBe(-64_000)
    expect(ls.find(l => l.partitionId === `${CREDITS}:purchased`)?.remaining).toBe(0)
    expect(ls.find(l => l.partitionId === `${CREDITS}:bonus`)?.remaining).toBe(47_200)
  })
  it("compensation takes the expiring lot first and never changes an expiry", async () => {
    const w = world()
    await w.debt("u1", 100_000)
    const exp = T0 + 5 * 86_400_000
    await w.storage.commit("u1", [
      { id: "old:m", accountId: "u1", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:purchased`, restriction: [], amount: 50_000, lotId: "old", occurredAt: T0 - 5 },
      { id: "soon:m", accountId: "u1", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:purchased`, restriction: [], amount: 50_000, lotId: "soon", expiresAt: exp, occurredAt: T0 - 4 },
    ] as WalletEvent[])
    // The debt is not compensated by an old lot already there (only a landing entry compensates), so land a payment.
    await applyPayment(w.deps, w.pay("credits_2400", 2000, "u1"))
    const burns = (await w.storage.loadEvents("u1")).filter(e => e.id.includes(":comp:burn:"))
    expect(burns.map(b => [b.lotId, b.amount])).toEqual([["soon", 50_000], ["old", 50_000]])
    expect((await w.lots("u1")).find(l => l.id === "soon")?.expiresAt).toBe(exp)
  })
  it("O3 counts the credits a lot holds (remaining - reserved), floor is not part of it: a bounded short lot holding credits compensates, one holding none does not", async () => {
    const w = world()
    await w.debt("u1", 100_000)
    await w.storage.commit("u1", [
      { id: "short:m", accountId: "u1", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:purchased`, restriction: [], amount: 500, lotId: "short", floor: -100, occurredAt: T0 - 3 },
      // holds no credits: mint 0, drawn 30 into its floor (remaining -30)
      { id: "empty:m", accountId: "u1", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:purchased`, restriction: [], amount: 0, lotId: "empty", floor: -50, occurredAt: T0 - 2 },
      { id: "empty:b", accountId: "u1", kind: "burn", asset: CREDITS, partitionId: `${CREDITS}:purchased`, restriction: [], amount: 30, lotId: "empty", occurredAt: T0 - 2 },
    ] as WalletEvent[])
    await applyPayment(w.deps, w.pay("credits_2400", 2000, "u1"))
    const burns = (await w.storage.loadEvents("u1")).filter(e => e.id.includes(":comp:burn:"))
    expect(burns.map(b => [b.lotId, b.amount])).toEqual([["short", 500], [expect.stringMatching(/:cin$/), 99_500]])
    const lots = await w.lots("u1")
    expect(lots.find(l => l.id === "short")?.remaining).toBe(0)
    expect(lots.find(l => l.id === "empty")?.remaining).toBe(-30)
    expect(lots.find(l => l.id === debtLotId("u1", CREDITS))?.remaining).toBe(0)
  })
  it("no debt: the payment writes exactly what it wrote before", async () => {
    const w = world()
    const f = w.pay("credits_2400", 2000, "u1")
    await applyPayment(w.deps, f)
    expect((await w.storage.loadEvents("u1")).some(e => e.id.includes(":comp:"))).toBe(false)
  })
  it("a replay of the same payment writes nothing more and does not compensate twice", async () => {
    const w = world()
    await w.debt("u1", 100_000)
    const f = w.pay("credits_2400", 2000, "u1")
    await applyPayment(w.deps, f)
    const before = (await w.storage.loadEvents("u1")).length
    expect((await applyPayment(w.deps, f)).status).toBe("replayed")
    expect((await w.storage.loadEvents("u1")).length).toBe(before)
  })
  it("a refused payment compensates nothing: no credits landed", async () => {
    const w = world()
    await w.debt("u1", 100_000)
    const out = await applyPayment(w.deps, w.pay("credits_2400", 1999, "u1"))
    expect(out.status).toBe("refused")
    expect((await w.lots("u1")).find(l => l.id === debtLotId("u1", CREDITS))?.remaining).toBe(-100_000)
  })
  it("another asset's debt is not paid by this asset's credits", async () => {
    const w = world()
    const lot = debtLotId("u1", "OTHER_CREDITS")
    await w.storage.commit("u1", [
      { id: "o:m", accountId: "u1", kind: "mint", asset: "OTHER_CREDITS", partitionId: "OTHER_CREDITS:debt", restriction: [], amount: 0, lotId: lot, floor: null, occurredAt: T0 - 1 },
      { id: "o:b", accountId: "u1", kind: "burn", asset: "OTHER_CREDITS", partitionId: "OTHER_CREDITS:debt", restriction: [], amount: 70, lotId: lot, occurredAt: T0 - 1 },
    ] as WalletEvent[])
    await applyPayment(w.deps, w.pay("credits_2400", 2000, "u1"))
    expect((await w.lots("u1")).find(l => l.id === lot)?.remaining).toBe(-70)
  })

  // #3003 O3 wired in the other entry paths that land owned credits (same commit).
  it("BILL-OVERDRAFT-ENTRIES: a transfer that lands credits on the destination compensates that account's debt in the same commit", async () => {
    // The demo manifest declares no transfers, so this world enables allocate for it.
    const clock = new ManualClock(T0)
    const storage = new InMemoryStorage(clock)
    const state = new InMemoryBillingState()
    const manifest = demo(s => withOverdraft(`overdraft:\n  limits: { ${CREDITS}: 100000 }`)(s).replace(
      "\ngrants:",
      "\ntransfers:\n  allow: [allocate]\n  from: [\"DEMO_CREDITS:purchased\"]\n  expiry: inherit\n\ngrants:",
    ))
    const deps = { manifest, storage, clock, state }
    const lots = async (account: string) => fold(await storage.loadEvents(account), clock.nowMs())
    const debt = async (account: string, amount: number) => {
      const lot = debtLotId(account, CREDITS)
      const base = { accountId: account, asset: CREDITS, partitionId: `${CREDITS}:debt`, restriction: [] as string[], lotId: lot, occurredAt: T0 - 1 }
      await storage.commit(account, [
        { ...base, id: `${lot}:mint`, kind: "mint", amount: 0, floor: null },
        { ...base, id: `${lot}:draw`, kind: "burn", amount },
      ] as WalletEvent[])
    }
    await debt("dst", 50_000)
    await debt("src", 50_000)
    // source gets purchased credits to transfer (above its own debt, so the allocate is fundable)
    await storage.commit("src", [
      { id: "src:m", accountId: "src", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:purchased`, restriction: [], amount: 200_000, lotId: "src:lot", occurredAt: T0 - 2 },
    ] as WalletEvent[])
    const { applyTransfer } = await import("../transfers.js")
    const out = await applyTransfer(deps, { kind: "allocate", ref: "tr:1", parentId: "src", childId: "dst", amount: 80_000, at: T0 })
    expect(out.status).toBe("applied")
    expect((await lots("dst")).find(l => l.id === debtLotId("dst", CREDITS))?.remaining).toBe(0)
    // compensation consumed the landed transfer credit, not the source account's debt
    const dstEvents = await storage.loadEvents("dst")
    expect(dstEvents.some(e => (e as { origin?: string }).origin === "compensation")).toBe(true)
    expect((await lots("src")).find(l => l.id === debtLotId("src", CREDITS))?.remaining).toBe(-50_000)
    // A replay is answered without writing compensation twice.
    const replay = await applyTransfer(deps, { kind: "allocate", ref: "tr:1", parentId: "src", childId: "dst", amount: 80_000, at: T0 })
    expect(replay.status).toBe("replayed")
    expect((await storage.loadEvents("dst")).filter(e => (e as { origin?: string }).origin === "compensation").length).toBe(2)
  })

  it("BILL-OVERDRAFT-ENTRIES: a give-back (refund reversal) that lands credits compensates debt in the same commit", async () => {
    const w = world()
    // paid -> refunded -> debt exists -> refund reversed (give-back mints credits)
    const f = w.pay("credits_2400", 2000, "u1")
    await applyPayment(w.deps, f)
    const { applyRefund, applyRefundReversal } = await import("../reclaim.js")
    await applyRefund(w.deps, { type: "refund", movement: "stripe:re_1", rail: "stripe", paymentMovement: f.movement, amountMinor: 2000, at: T0 + 1 }, { accountId: "u1" })
    // create debt after refund (simulates overdraw while balance was low)
    await w.debt("u1", 40_000)
    const before = (await w.lots("u1")).find(l => l.id === debtLotId("u1", CREDITS))?.remaining
    expect(before).toBe(-40_000)
    // A reversal carries the refund's own movement (see deferred-facts.test.ts).
    const rev = await applyRefundReversal(w.deps, { type: "refund_reversed", movement: "stripe:re_1", rail: "stripe", paymentMovement: f.movement, amountMinor: 2000, at: T0 + 2 }, { accountId: "u1" })
    expect(rev.status).toBe("applied")
    const ls = await w.lots("u1")
    // give-back minted purchased credits then compensation repaid debt
    expect(ls.find(l => l.id === debtLotId("u1", CREDITS))?.remaining).toBe(0)
    const events = await w.storage.loadEvents("u1")
    const comp = events.filter(e => (e as { origin?: string }).origin === "compensation" && (e as { cause?: string }).cause === "stripe:re_1")
    expect(comp.map(e => [e.kind, e.amount])).toEqual([["burn", 40_000], ["repay", 40_000]])
  })

  it("BILL-OVERDRAFT-ENTRIES: a grant top-up lands credits and compensates debt in the same commit", async () => {
    const clock = new ManualClock(T0)
    const storage = new InMemoryStorage(clock)
    const state = new InMemoryBillingState()
    // free-weekly is restricted [unearned] in the demo manifest, and restricted
    // lots never compensate (planCompensation keeps them out) — lift the restriction
    // here so the grant lands owned, compensable credits.
    const manifest = demo(s => withOverdraft(`overdraft:\n  limits: { ${CREDITS}: 50000 }`)(s).replace(
      `"DEMO_CREDITS:free-weekly",  asset: DEMO_CREDITS, restriction: [unearned]`,
      `"DEMO_CREDITS:free-weekly",  asset: DEMO_CREDITS, restriction: []`,
    ))
    const deps = { manifest, storage, clock, state }
    // existing free-weekly remainder + standing debt
    await storage.commit("u1", [
      { id: "oldfree:m", accountId: "u1", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:free-weekly`, restriction: [], amount: 300, lotId: "oldfree", occurredAt: T0 - 2 },
    ] as WalletEvent[])
    const lot = debtLotId("u1", CREDITS)
    await storage.commit("u1", [
      { id: `${lot}:m`, accountId: "u1", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:debt`, restriction: [], amount: 0, lotId: lot, floor: null, occurredAt: T0 - 1 },
      { id: `${lot}:d`, accountId: "u1", kind: "burn", asset: CREDITS, partitionId: `${CREDITS}:debt`, restriction: [], amount: 800, lotId: lot, occurredAt: T0 - 1 },
    ] as WalletEvent[])
    const { applyGrant } = await import("../grants.js")
    // free-weekly-topup is a cron top-up grant (fixedMinor 1000, partition DEMO_CREDITS:free-weekly, eligible plans [none])
    const out = await applyGrant(deps, "free-weekly-topup", { accountId: "u1", at: T0, activeOffers: [] })
    expect(out.status).toBe("applied")
    const ls = fold(await storage.loadEvents("u1"), T0)
    expect(ls.find(l => l.id === debtLotId("u1", CREDITS))?.remaining).toBe(0)
    // wiped old remainder, minted 1000, compensated 800 from the newly minted lot
    const free = ls.filter(l => l.partitionId === `${CREDITS}:free-weekly`)
    expect(free.reduce((s, l) => s + Math.max(0, l.remaining - l.reserved), 0)).toBe(200)
    const comp = (await storage.loadEvents("u1")).filter(e => (e as { origin?: string }).origin === "compensation")
    expect(comp.map(e => [e.kind, e.amount])).toEqual([["burn", 800], ["repay", 800]])
  })

  it("BILL-OVERDRAFT-ENTRIES: a yearly period's include drops compensate recurring debt without event-id collisions", async () => {
    const clock = new ManualClock(T0)
    const storage = new InMemoryStorage(clock)
    const state = new InMemoryBillingState()
    const manifest = loadBillingManifestForTest("demo", withOverdraft(`overdraft:\n  limits: { ${CREDITS}: 100000 }`))
    const deps = { manifest, storage, clock, state }
    const { runDueIncludes } = await import("../periods.js")
    const { addMonthsUtc } = await import("../model.js")
    // A yearly period gives 12 monthly drops; a monthly one gives its single drop
    // at open, so only a yearly period exercises runDueIncludes after the opening.
    await state.putPeriod({
      id: "stripe:sub-year", accountId: "u2", offerId: "demo_go_month_eur",
      startAt: T0, endAt: addMonthsUtc(T0, 12), interval: "year", graceMs: 0,
      status: "active", given: [], features: [],
    })
    const lot = debtLotId("u2", CREDITS)
    const makeDebt = async (amount: number, at: number, tag: string, openLot: boolean) => {
      // The debt lot is opened once; a recurring debt is a further burn on it.
      const evs: WalletEvent[] = openLot
        ? [{ id: `${tag}:m`, accountId: "u2", kind: "mint", asset: CREDITS, partitionId: `${CREDITS}:debt`, restriction: [], amount: 0, lotId: lot, floor: null, occurredAt: at } as WalletEvent]
        : []
      evs.push({ id: `${tag}:d`, accountId: "u2", kind: "burn", asset: CREDITS, partitionId: `${CREDITS}:debt`, restriction: [], amount, lotId: lot, occurredAt: at } as WalletEvent)
      await storage.commit("u2", evs)
    }
    // Drop 0 at T0: debt of 10_000 compensated by the minted include (60_000).
    await makeDebt(10_000, T0 - 1, "d0", true)
    clock.set(T0)
    const r1 = await runDueIncludes(deps)
    expect(r1.given).toBe(1)
    let ls = fold(await storage.loadEvents("u2"), clock.nowMs())
    expect(ls.find(l => l.id === lot)?.remaining).toBe(0)
    // Debt recurs before drop 1: the per-drop cause must keep compensation ids apart.
    await makeDebt(20_000, T0 + 1, "d1", false)
    const t1 = addMonthsUtc(T0, 1)
    clock.set(t1)
    const r2 = await runDueIncludes(deps)
    expect(r2.given).toBe(1)
    ls = fold(await storage.loadEvents("u2"), clock.nowMs())
    expect(ls.find(l => l.id === lot)?.remaining).toBe(0)
    const comp = (await storage.loadEvents("u2")).filter(e => (e as { origin?: string }).origin === "compensation")
    expect(comp.map(e => e.id).sort()).toEqual([
      "stripe:sub-year:incl:0:comp:burn:stripe:sub-year:incl:0:credits",
      "stripe:sub-year:incl:0:comp:repay:DEMO_CREDITS",
      "stripe:sub-year:incl:1:comp:burn:stripe:sub-year:incl:1:credits",
      "stripe:sub-year:incl:1:comp:repay:DEMO_CREDITS",
    ].sort())
  })
})

/** debtLotId and resolveLimit name the asset by its canonical ref: a lowercase or prefixed spelling is the same asset. */
describe("debtLotId and resolveLimit use the canonical asset ref", () => {
  it("a lowercase and a prefixed spelling are the same asset", () => {
    const m = demo(withOverdraft("overdraft:\n  limits: { DEMO_CREDITS: 500 }"))
    expect(debtLotId("u1", "demo_credits")).toBe(debtLotId("u1", "DEMO_CREDITS"))
    expect(debtLotId("u1", "aip://49/demo_credits")).toBe(debtLotId("u1", "DEMO_CREDITS"))
    expect(debtLotId("u1", "demo_credits")).not.toBe(debtLotId("u1", "OTHER_CREDITS"))
    expect(resolveLimit(m, "demo_credits")).toBe(500)
    expect(resolveLimit(m, "aip://49/demo_credits")).toBe(500)
    expect(resolveLimit(m, "DEMO_CREDITS")).toBe(500)
  })
})
