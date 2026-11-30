/**
 * BILL-OVERDRAFT-ORDER: the one draw order — owned lots first, the overdraft
 * lot (a negative floor, e.g. the debt lot of a postpaid account) last, then
 * soonest expiry, then oldest. A possible debt never displaces real credits,
 * whatever the lots' ages: the debt lot is drawn last, not never.
 */
import type { Lot, WalletEvent } from "@agentproto/wallet"
import { describe, expect, it } from "vitest"
import { createDebit, createHolds, drawOrder } from "../spend/index.js"
import { InMemoryStorage, ManualClock } from "../testing/index.js"

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const ASSET = "credits"
const mint = (lot: string, amount: number, extra: Partial<WalletEvent> = {}): WalletEvent => ({
  id: `mint:${lot}`, accountId: "acct", kind: "mint", asset: ASSET, partitionId: "main", restriction: [], amount, lotId: lot, occurredAt: T0, ...extra,
})
async function setup(mints: WalletEvent[]) {
  const clock = new ManualClock(T0)
  const storage = new InMemoryStorage(clock)
  if (mints.length > 0) await storage.commit("acct", mints)
  return { clock, storage, debit: createDebit({ storage, clock }, { asset: ASSET }), holds: createHolds({ storage, clock }, { asset: ASSET }) }
}
const burns = async (s: { storage: InMemoryStorage }) => (await s.storage.loadEvents("acct")).filter(e => e.kind === "burn")

describe("BILL-OVERDRAFT-ORDER: owned credits are consumed before the overdraft lot", () => {
  it("a debit draws the credits without expiry before the possible debt, whatever the lots' ages", async () => {
    // The debt lot (a bounded short position, no expiry) is minted BEFORE the owned
    // credits: under an expiry-then-age order it would be drawn first.
    const s = await setup([mint("debt", 0, { floor: -500 }), mint("credits", 300, { occurredAt: T0 + 1_000 })])
    expect(await s.debit.debit({ accountId: "acct", key: "d1", amount: 300, shortfall: "refuse" })).toMatchObject({ ok: true, charged: 300, shortfall: 0 })
    expect((await burns(s)).map(b => [b.lotId, b.amount])).toEqual([["credits", 300]])
  })

  it("once the owned credits are gone, the overdraft lot is drawn: last, not never", async () => {
    const s = await setup([mint("debt", 0, { floor: -500 }), mint("credits", 300, { occurredAt: T0 + 1_000 })])
    await s.debit.debit({ accountId: "acct", key: "d1", amount: 300, shortfall: "refuse" })
    expect(await s.debit.debit({ accountId: "acct", key: "d2", amount: 100, shortfall: "refuse" })).toMatchObject({ ok: true, charged: 100, shortfall: 0 })
    expect((await burns(s)).map(b => [b.lotId, b.amount])).toEqual([["credits", 300], ["debt", 100]])
  })

  it("a debit that spans draws the owned lots first and the overdraft only for the rest", async () => {
    const s = await setup([mint("debt", 0, { floor: -500 }), mint("credits", 200, { occurredAt: T0 + 1_000 })])
    expect(await s.debit.debit({ accountId: "acct", key: "d1", amount: 300, shortfall: "refuse" })).toMatchObject({ ok: true, charged: 300, shortfall: 0 })
    expect((await burns(s)).map(b => [b.lotId, b.amount])).toEqual([["credits", 200], ["debt", 100]])
  })

  it("a hold reserves the credits before the overdraft lot", async () => {
    const s = await setup([mint("debt", 0, { floor: -500 }), mint("credits", 300, { occurredAt: T0 + 1_000 })])
    const r = await s.holds.hold({ accountId: "acct", key: "h1", amount: 300 })
    expect(r.ok && r.hold.draws).toEqual([{ lotId: "credits", partitionId: "main", restriction: [], amount: 300 }])
  })

  it("a hold that spans reserves the owned lots first and the overdraft only for the rest", async () => {
    const s = await setup([mint("debt", 0, { floor: -500 }), mint("credits", 200, { occurredAt: T0 + 1_000 })])
    const r = await s.holds.hold({ accountId: "acct", key: "h1", amount: 300 })
    expect(r.ok && r.hold.draws.map(d => [d.lotId, d.amount])).toEqual([["credits", 200], ["debt", 100]])
  })
})

describe("the one draw order, as a function", () => {
  const lot = (id: string, over: Partial<Lot> = {}): Lot => ({
    id, accountId: "acct", asset: ASSET, partitionId: "main", restriction: [], original: 0, remaining: 0, reserved: 0, sourceEventId: `mint:${id}`, status: "active", createdAt: T0, ...over,
  })
  it("orders owned lots first, the overdraft last, then soonest expiry, then oldest", () => {
    const owned = lot("owned")
    const older = lot("older", { createdAt: T0 - 10 })
    const expiring = lot("expiring", { expiresAt: T0 + 10 })
    const debt = lot("debt", { floor: -500 })
    expect([owned, older, expiring, debt].sort(drawOrder).map(l => l.id)).toEqual(["expiring", "older", "owned", "debt"])
  })
  it("an unbounded short position is an overdraft lot too: it is ordered last", () => {
    const unbounded = lot("unbounded", { floor: null })
    const owned = lot("owned")
    expect([unbounded, owned].sort(drawOrder).map(l => l.id)).toEqual(["owned", "unbounded"])
  })
})
