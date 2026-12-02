/**
 * Contract tests for the state port (`BillingStateStore`): periods, one-time
 * access, the payment-to-account link and the deferred facts, framework-free:
 *
 *   for (const c of billingStateContractCases(ctx)) it(c.name, c.run)
 *
 * These pin what the payment path reads back from the state, whatever keeps
 * it. Whether the state joins the journal's transaction is pinned by
 * STORE-CONC-TX in `storeConcurrencyContractCases`.
 */
import type { BillingStateStore, DeferredFact, PeriodRecord } from "../ports.js"
import type { ConformanceCase } from "../testing/conformance.js"
import { canonicalJson } from "./support.js"

export interface BillingStateContractContext {
  /** A fresh, empty state store for one case. */
  state: () => BillingStateStore
}

class StateContractError extends Error {}
const check = (c: unknown, msg: string): void => {
  if (!c) throw new StateContractError(msg)
}
/** Equality of JSON values, whatever the key order a store reads back (a JSONB column reorders keys). */
const eq = (a: unknown, b: unknown, msg: string): void => check(canonicalJson(a) === canonicalJson(b), `${msg}: expected ${canonicalJson(b)}, got ${canonicalJson(a)}`)

const period = (id: string, accountId: string, offerId: string, over: Partial<PeriodRecord> = {}): PeriodRecord => ({
  id, accountId, offerId, startAt: 0, endAt: 1, interval: "month", graceMs: 0, status: "active", given: [0], features: ["f"], ...over,
})

export function billingStateContractCases(ctx: BillingStateContractContext): ConformanceCase[] {
  const cases: ConformanceCase[] = [
    {
      name: "STATE-PERIOD putPeriod inserts or replaces by id, getPeriod reads it back whole, listPeriods filters by account and offer",
      run: async () => {
        const s = ctx.state()
        eq(await s.getPeriod("p1"), null, "an unknown period")
        await s.putPeriod(period("p1", "a", "o1", { endAt: 1 }))
        await s.putPeriod(period("p2", "a", "o2", { endAt: 2 }))
        await s.putPeriod(period("p3", "b", "o1", { endAt: 3 }))
        await s.putPeriod(period("p1", "a", "o1", { endAt: 1, status: "closed", closedAt: 5, closedReason: "canceled", given: [0, 1] }))
        const p1 = await s.getPeriod("p1")
        eq([p1?.status, p1?.closedAt, p1?.closedReason, p1?.given, p1?.features], ["closed", 5, "canceled", [0, 1], ["f"]], "the replaced period")
        eq((await s.listPeriods({ accountId: "a" })).map(x => x.id).sort(), ["p1", "p2"], "the periods of account a")
        eq((await s.listPeriods({ offerId: "o1" })).map(x => x.id).sort(), ["p1", "p3"], "the periods of offer o1")
        eq((await s.listPeriods({ accountId: "a", offerId: "o1" })).map(x => x.id), ["p1"], "both filters")
        eq((await s.listPeriods()).length, 3, "every period")
      },
    },
    {
      name: "STATE-PERIOD-COPY a period read back is a copy: changing it changes nothing stored",
      run: async () => {
        const s = ctx.state()
        const p = period("p1", "a", "o1")
        await s.putPeriod(p)
        p.given.push(9)
        const read = await s.getPeriod("p1")
        check(read !== null, "the period vanished")
        if (!read) return
        read.given.push(8)
        eq((await s.getPeriod("p1"))?.given, [0], "the stored period after both changes")
      },
    },
    {
      name: "STATE-ACCESS putAccess inserts or replaces by id, listAccess answers the account's accesses only",
      run: async () => {
        const s = ctx.state()
        eq(await s.getAccess("x"), null, "an unknown access")
        await s.putAccess({ id: "ac1", accountId: "a", features: ["f"] })
        await s.putAccess({ id: "ac2", accountId: "b", features: ["g"] })
        await s.putAccess({ id: "ac1", accountId: "a", features: ["f"], revokedAt: 7 })
        eq(await s.getAccess("ac1"), { id: "ac1", accountId: "a", features: ["f"], revokedAt: 7 }, "the replaced access")
        eq((await s.listAccess("a")).map(x => x.id), ["ac1"], "the accesses of account a")
        eq(await s.listAccess("nobody"), [], "an account with none")
      },
    },
    {
      name: "STATE-PAYMENT the payment-to-account link reads back, an unknown movement answers null, and the same link twice is a replay",
      run: async () => {
        const s = ctx.state()
        eq(await s.paymentAccount("pay"), null, "an unknown movement")
        await s.putPayment("pay", "a")
        await s.putPayment("pay", "a")
        eq(await s.paymentAccount("pay"), "a", "the link")
      },
    },
  ]

  const probe = ctx.state()
  if (typeof probe.deferFact === "function" && typeof probe.takeDeferred === "function") {
    cases.push({
      name: "STATE-DEFERRED a deferred fact is kept once by its identity, a dispute's statuses are distinct facts, and two takes hand the facts out once",
      run: async () => {
        const s = ctx.state()
        const refund: DeferredFact = { type: "refund", movement: "r1", rail: "x", paymentMovement: "pay", amountMinor: 1, at: 1 }
        const dispute = (status: "opened" | "won"): DeferredFact => ({ type: "dispute", movement: "d1", rail: "x", paymentMovement: "pay", status, amountMinor: 1, currency: "EUR", at: 1 })
        await s.deferFact!("pay", refund)
        await s.deferFact!("pay", refund)
        await s.deferFact!("pay", dispute("opened"))
        await s.deferFact!("pay", dispute("won"))
        await s.deferFact!("other", { ...refund, paymentMovement: "other" })
        const taken = await Promise.all([s.takeDeferred!("pay"), s.takeDeferred!("pay")])
        eq(taken.map(t => t.length).sort(), [0, 3], "the facts of the payment, handed out once")
        eq(await s.takeDeferred!("pay"), [], "a third take")
        eq((await s.takeDeferred!("other")).length, 1, "the facts of another payment are untouched")
      },
    })
  }

  return cases
}
