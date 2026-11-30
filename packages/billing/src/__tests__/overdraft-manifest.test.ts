/**
 * K2: the `overdraft` field of the manifest (AIP-74 O8), the resolution of an
 * account's limit, and the compensation of a debt by the payment that lands
 * credits (O3, BILL-OVERDRAFT-ENTRIES for the payment entry, -REPAY-EXPIRY and
 * -HOLD-RECHARGE-RELEASE for the cases around it).
 */
import { fold, type WalletEvent } from "@agentproto/wallet"
import { describe, expect, it } from "vitest"
import { applyPayment, debtLotId, resolveLimit, accountLimit, type PaymentFact } from "./cases-kit.js"
import { loadBillingManifestForTest } from "./cases-kit.js"
import { InMemoryBillingState, InMemoryStorage, ManualClock, MemoryOverdraftStore } from "../testing/index.js"

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const CREDITS = "DEMO_CREDITS"
const withOverdraft = (block: string) => (src: string) => src.replace("primaryAsset: DEMO_CREDITS\n", `primaryAsset: DEMO_CREDITS\n${block}\n`)
const demo = (edit?: (s: string) => string) => loadBillingManifestForTest("demo", edit)

describe("the overdraft field of the manifest", () => {
  it("is optional and per asset, at the application and the offer tier, aip:// refs normalised", () => {
    const m = demo(s =>
      withOverdraft("overdraft:\n  limits: { aip://49/DEMO_CREDITS: 5000 }")(s).replace(
        "  - { id: credits_2400, price:",
        "  - { id: credits_2400, overdraft: { limits: { DEMO_CREDITS: 0 } }, price:",
      ),
    )
    expect(m.overdraft).toEqual({ limits: { DEMO_CREDITS: 5000 } })
    expect(m.derived.offers.get("credits_2400")?.overdraft).toEqual({ limits: { DEMO_CREDITS: 0 } })
    expect(demo().overdraft).toBeUndefined()
  })
  it.each([
    ["an undeclared asset", "overdraft:\n  limits: { NOPE_CREDITS: 100 }", /unknown asset 'NOPE_CREDITS'/],
    ["a fiat asset", "overdraft:\n  limits: { EUR: 100 }", /fiat/],
    ["a negative limit", "overdraft:\n  limits: { DEMO_CREDITS: -1 }", /overdraft/],
    ["a fractional limit", "overdraft:\n  limits: { DEMO_CREDITS: 1.5 }", /overdraft/],
    ["a limit that is not a number", "overdraft:\n  limits: { DEMO_CREDITS: lots }", /overdraft/],
    ["an unknown key", "overdraft:\n  limits: { DEMO_CREDITS: 1 }\n  floor: 3", /overdraft/],
  ])("refuses %s", (_n, block, err) => {
    expect(() => demo(withOverdraft(block))).toThrow(err)
  })
  it("refuses an undeclared asset in an offer tier", () => {
    expect(() => demo(s => s.replace("  - { id: credits_2400, price:", "  - { id: credits_2400, overdraft: { limits: { NOPE: 1 } }, price:"))).toThrow(/offers\.credits_2400\.overdraft: unknown asset/)
  })
})

describe("O8: the limit of an account, three tiers", () => {
  const m = demo(s =>
    withOverdraft("overdraft:\n  limits: { DEMO_CREDITS: 5000 }")(s)
      .replace("  - { id: credits_2400, price:", "  - { id: credits_2400, overdraft: { limits: { DEMO_CREDITS: 800 } }, price:"),
  )
  it("the account tier wins, then the offer with an open period (the smallest), then the application", () => {
    expect(resolveLimit(m, CREDITS, { account: 100, openOfferIds: ["credits_2400"] })).toBe(100)
    expect(resolveLimit(m, CREDITS, { account: 0 })).toBe(0)
    expect(resolveLimit(m, CREDITS, { account: null })).toBeNull()
    expect(resolveLimit(m, CREDITS, { openOfferIds: ["credits_2400"] })).toBe(800)
    expect(resolveLimit(m, CREDITS, { openOfferIds: ["credits_2400", "demo_go_month_eur"] })).toBe(800)
    expect(resolveLimit(m, CREDITS, {})).toBe(5000)
  })
  it("O12: an open dispute counts the limit as 0", () => {
    expect(resolveLimit(m, CREDITS, { account: null, disputeOpen: true })).toBe(0)
  })
  it("absent at every tier: unbounded when the manifest names the asset in a tier, 0 when it declares no overdraft", () => {
    const offerOnly = demo(s => s.replace("  - { id: credits_2400, price:", "  - { id: credits_2400, overdraft: { limits: { DEMO_CREDITS: 800 } }, price:"))
    expect(resolveLimit(offerOnly, CREDITS, {})).toBeNull()
    expect(resolveLimit(demo(), CREDITS, {})).toBe(0)
  })
  it("an offer tier applies only while its period is open: not past its end, grace counted, closed never", async () => {
    const state = new InMemoryBillingState()
    const deps = { manifest: m, state }
    const day = 86_400_000
    const period = (over: Record<string, unknown>) => ({ id: "p1", accountId: "u1", offerId: "credits_2400", startAt: T0 - 30 * day, endAt: T0 + 30 * day, interval: "month" as const, graceMs: 0, status: "active" as const, given: [], features: [], ...over })
    await state.putPeriod(period({}))
    expect(await accountLimit(deps, "u1", CREDITS, T0)).toBe(800)
    // an active period whose end has passed and that nobody swept: not open
    await state.putPeriod(period({ endAt: T0 - day }))
    expect(await accountLimit(deps, "u1", CREDITS, T0)).toBe(5000)
    // past_due: open until its grace ends (rule 17), then not
    await state.putPeriod(period({ status: "past_due", endAt: T0 - day, graceEndsAt: T0 + day }))
    expect(await accountLimit(deps, "u1", CREDITS, T0)).toBe(800)
    await state.putPeriod(period({ status: "past_due", endAt: T0 - 3 * day, graceEndsAt: T0 - day }))
    expect(await accountLimit(deps, "u1", CREDITS, T0)).toBe(5000)
    await state.putPeriod(period({ status: "closed" }))
    expect(await accountLimit(deps, "u1", CREDITS, T0)).toBe(5000)
  })
  it("reads the account tier from the store and the open periods from the state", async () => {
    const state = new InMemoryBillingState()
    const overdraft = new MemoryOverdraftStore()
    const deps = { manifest: m, state, overdraft }
    expect(await accountLimit(deps, "u1", CREDITS, T0)).toBe(5000)
    await overdraft.appendAccountLimit("u1", CREDITS, { limit: 42, setAt: T0 })
    expect(await accountLimit(deps, "u1", CREDITS, T0)).toBe(42)
    await overdraft.appendAccountLimit("u1", CREDITS, { limit: null, setAt: T0 })
    expect(await accountLimit(deps, "u1", CREDITS, T0)).toBeNull()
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
})
