import { describe, it, expect } from "vitest"
import type { WalletEvent } from "../fold.js"
import type { AssetRef } from "../asset.js"
import { UNRESTRICTED } from "../restriction-lattice.js"
import { InMemoryStorage } from "./in-memory-storage.js"

/**
 * The storage contract cases (STORE-*): what a conformant StoragePort adapter
 * must enforce at `commit`, whatever backs it. The reference adapter here is
 * in-memory; the cases are written against the port's documented contract, not
 * against this adapter's implementation details.
 */

const CREDIT: AssetRef = "ACME_CREDITS"
const P = "ACME_CREDITS:general"
const NOW = 10_000

function ev(p: Partial<WalletEvent> & Pick<WalletEvent, "kind" | "amount" | "lotId">): WalletEvent {
  return {
    id: p.id ?? `${p.kind}-${p.lotId}-${p.amount}`,
    accountId: "acct-1",
    asset: CREDIT,
    partitionId: P,
    restriction: UNRESTRICTED,
    occurredAt: NOW,
    ...p,
  }
}

describe("storage contract", () => {
  it("STORE-FLOOR: a lot with a negative floor is drawn down to its floor and no further", async () => {
    const store = new InMemoryStorage(NOW)
    const acct = "acct-1"
    await store.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "S", amount: 0, floor: -1000 })])

    // Drawing into the negative is the point of a bounded short position.
    await store.commit(acct, [ev({ id: "b1", kind: "burn", lotId: "S", amount: 600 })])
    const lots = await store.loadLots(acct)
    expect(lots.find(l => l.id === "S")!.remaining).toBe(-600)
    expect(await store.spendableBalance(acct, CREDIT)).toBe(-600)

    // One short of the floor is still accepted.
    await store.commit(acct, [ev({ id: "b2", kind: "burn", lotId: "S", amount: 399 })])

    // Past the floor the commit is refused and writes nothing.
    await expect(
      store.commit(acct, [ev({ id: "b3", kind: "burn", lotId: "S", amount: 2 })]),
    ).rejects.toThrow(/overdraw on lot S/)
    const events = await store.loadEvents(acct)
    expect(events.filter(e => e.id === "b3")).toEqual([])
    expect((await store.loadLots(acct)).find(l => l.id === "S")!.remaining).toBe(-999)
  })

  it("STORE-FLOOR-NULL: a null floor disables the storage guard for that lot", async () => {
    const store = new InMemoryStorage(NOW)
    const acct = "acct-1"
    await store.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "U", amount: 0, floor: null })])

    // No lower bound: however far it is drawn, the commit is accepted. The only
    // bound left is the host's own logic.
    await store.commit(acct, [ev({ id: "b1", kind: "burn", lotId: "U", amount: 5000 })])
    expect((await store.loadLots(acct)).find(l => l.id === "U")!.remaining).toBe(-5000)
    expect(await store.spendableBalance(acct, CREDIT)).toBe(-5000)
  })

  it("STORE-CAPACITY: the reserve is bounded by the capacity, and the position may be negative", async () => {
    const store = new InMemoryStorage(NOW)
    const acct = "acct-1"
    await store.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "G", amount: 100 })])

    // A hold that does not fit the capacity is refused, not silently absorbed.
    await expect(
      store.commit(acct, [ev({ id: "r1", kind: "reserve", lotId: "G", amount: 150 })]),
    ).rejects.toThrow(/overdraw on lot G/)

    // One that fits is accepted.
    await store.commit(acct, [ev({ id: "r2", kind: "reserve", lotId: "G", amount: 100 })])

    // Spending into the reserve would drive the position below the floor.
    await expect(
      store.commit(acct, [ev({ id: "b1", kind: "burn", lotId: "G", amount: 1 })]),
    ).rejects.toThrow(/overdraw on lot G/)
    expect(await store.spendableBalance(acct, CREDIT)).toBe(0)
  })

  it("STORE-CAPACITY-SHORT: on a short lot the reserve may push the position negative, within the capacity", async () => {
    const store = new InMemoryStorage(NOW)
    const acct = "acct-1"
    // remaining 0, floor −1000: position 0, capacity 1000. A hold fits the
    // capacity even though it drives the position negative — the two numbers
    // diverge exactly here.
    await store.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "S", amount: 0, floor: -1000 })])

    await store.commit(acct, [ev({ id: "r1", kind: "reserve", lotId: "S", amount: 1000 })])
    expect(await store.spendableBalance(acct, CREDIT)).toBe(-1000)

    // One more than the capacity is refused, and writes nothing.
    await expect(
      store.commit(acct, [ev({ id: "r2", kind: "reserve", lotId: "S", amount: 1 })]),
    ).rejects.toThrow(/overdraw on lot S/)
    expect((await store.loadLots(acct)).find(l => l.id === "S")!.reserved).toBe(1000)
  })

  it("STORE-MINT-ONCE: a mint on an existing lot is refused", async () => {
    const store = new InMemoryStorage(NOW)
    const acct = "acct-1"
    await store.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "L1", amount: 500 })])

    // A second lot-creating event on the same lotId would silently replace the
    // lot in the fold: the commit refuses it and writes nothing.
    await expect(
      store.commit(acct, [ev({ id: "m2", kind: "mint", lotId: "L1", amount: 300 })]),
    ).rejects.toThrow(/lot L1 already exists/)
    await expect(
      store.commit(acct, [ev({ id: "c1", kind: "convert_in", lotId: "L1", amount: 300 })]),
    ).rejects.toThrow(/lot L1 already exists/)
    expect((await store.loadLots(acct)).find(l => l.id === "L1")!.remaining).toBe(500)
    expect(await store.spendableBalance(acct, CREDIT)).toBe(500)
  })
})
