/**
 * STORE-CONC-TX: the cut between the journal and the state, played on the
 * reference transactional pair (one object that is both the StoragePort and
 * the BillingStateStore, so every state write made inside a unit enlists in
 * its transaction). Where a state that does not enlist still leaves the
 * payment link behind (STORE-CONC-CUT), here the cut leaves NOTHING: journal,
 * payment link, period, all or nothing. The replay then applies the payment
 * whole, which is the contract a host gets by wiring its own store the same
 * way.
 */
import { describe, expect, it } from "vitest"
import { applyPayment, traceOf } from "../payment.js"
import type { PaymentFact } from "../settlement.js"
import { loadBillingManifestForTest } from "./cases-kit.js"
import { InMemoryStorage, InMemoryTransactionalStore, ManualClock } from "../testing/index.js"
import type { WalletEvent } from "@agentproto/wallet"

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)

/** The store with a cut injected into one `putPeriod`. */
class CutStore extends InMemoryTransactionalStore {
  cut = true
  override async putPeriod(p: Parameters<InMemoryTransactionalStore["putPeriod"]>[0]): Promise<void> {
    if (this.cut) throw new Error("cut between journal and state")
    return super.putPeriod(p)
  }
}

describe("STORE-CONC-TX", () => {
  it("a cut inside the unit leaves nothing at all: journal, link and period commit together, and the replay applies the payment whole", async () => {
    const clock = new ManualClock(NOW)
    const store = new CutStore(clock)
    const manifest = loadBillingManifestForTest("demo")
    const fact: PaymentFact = {
      type: "payment",
      movement: "stripe:pi_tx",
      rail: "stripe",
      offerId: "demo_go_month_eur",
      owner: { userId: "u1" },
      amountMinor: 500,
      taxMinor: 0,
      currency: "EUR",
      paidAt: clock.nowMs(),
    }
    await expect(
      applyPayment({ manifest, storage: store, clock, state: store }, fact),
    ).rejects.toThrow(/cut between journal and state/)
    // All or nothing: no fiat mint (so the money is not owed either), no
    // payment link, no period. Nothing of the payment exists anywhere.
    expect(await store.loadEvents("u1")).toEqual([])
    expect(await store.paymentAccount(fact.movement)).toBeNull()
    expect(await store.listPeriods({ accountId: "u1" })).toEqual([])

    // The cut heals and the replay applies the payment whole.
    store.cut = false
    const again = await applyPayment({ manifest, storage: store, clock, state: store }, fact)
    expect(again.status).toBe("applied")
    expect(await store.paymentAccount(fact.movement)).toBe("u1")
    const period = await store.getPeriod(fact.movement)
    expect(period?.status).toBe("active")
    const trace = (await traceOf(store, "u1", fact.movement)) as { id: string }[]
    expect(trace.some(e => e.id === `${fact.movement}:fiat`)).toBe(true)
    // The whole effect landed with the period, in the one transaction.
    expect(trace.filter(e => e.id !== `${fact.movement}:fiat`).length).toBeGreaterThan(0)
    // A replay through the transactional pair is a replay: nothing doubles.
    const replay = await applyPayment({ manifest, storage: store, clock, state: store }, fact)
    expect(replay.status).toBe("replayed")
    expect((await traceOf(store, "u1", fact.movement)).length).toBe(trace.length)
  })
})

describe("STORE-CONC-SERIAL", () => {
  const mint = (id: string, accountId: string, lotId: string, amount: number): WalletEvent => ({
    id,
    accountId,
    kind: "mint",
    asset: "credits",
    partitionId: "main",
    restriction: [],
    amount,
    lotId,
    occurredAt: NOW,
  })

  it("two units for two different accounts on one connection run one at a time, never clobbering: both land whole (journal adapter)", async () => {
    const clock = new ManualClock(NOW)
    const store = new InMemoryStorage(clock)
    const order: string[] = []
    await Promise.all([
      store.withAccount("acct-1", async () => {
        order.push("u1-start")
        await store.commit("acct-1", [mint("e1", "acct-1", "L", 100)])
        order.push("u1-end")
      }),
      store.withAccount("acct-2", async () => {
        order.push("u2-start")
        await store.commit("acct-2", [mint("e2", "acct-2", "M", 50)])
        order.push("u2-end")
      }),
    ])
    // One transaction at a time per connection: the second unit waited for
    // the running one; the two bodies never interleaved, nothing clobbered.
    expect(order).toEqual(["u1-start", "u1-end", "u2-start", "u2-end"])
    expect((await store.loadEvents("acct-1")).map(e => e.id)).toEqual(["e1"])
    expect((await store.loadEvents("acct-2")).map(e => e.id)).toEqual(["e2"])
  })

  it("the transactional pair serializes them the same way, and the state writes of each unit land in their own transaction", async () => {
    const clock = new ManualClock(NOW)
    const store = new InMemoryTransactionalStore(clock)
    const order: string[] = []
    await Promise.all([
      store.withAccount("acct-1", async () => {
        order.push("u1-start")
        await store.commit("acct-1", [mint("e1", "acct-1", "L", 100)])
        await store.putPayment("mv-1", "acct-1")
        order.push("u1-end")
      }),
      store.withAccount("acct-2", async () => {
        order.push("u2-start")
        await store.commit("acct-2", [mint("e2", "acct-2", "M", 50)])
        await store.putPayment("mv-2", "acct-2")
        order.push("u2-end")
      }),
    ])
    expect(order).toEqual(["u1-start", "u1-end", "u2-start", "u2-end"])
    expect((await store.loadEvents("acct-1")).map(e => e.id)).toEqual(["e1"])
    expect((await store.loadEvents("acct-2")).map(e => e.id)).toEqual(["e2"])
    expect(await store.paymentAccount("mv-1")).toBe("acct-1")
    expect(await store.paymentAccount("mv-2")).toBe("acct-2")

    // A failing unit of one account leaves the other account's landed work
    // alone, and nothing of its own.
    await expect(
      Promise.all([
        store.withAccount("acct-1", async () => {
          await store.commit("acct-1", [mint("e3", "acct-1", "L3", 10)])
          await store.putPayment("mv-3", "acct-1")
          throw new Error("unit failed")
        }),
        store.withAccount("acct-2", async () => {
          await store.commit("acct-2", [mint("e4", "acct-2", "M4", 10)])
          await store.putPayment("mv-4", "acct-2")
        }),
      ]),
    ).rejects.toThrow(/unit failed/)
    expect((await store.loadEvents("acct-1")).map(e => e.id)).toEqual(["e1"])
    expect(await store.paymentAccount("mv-3")).toBeNull()
    expect((await store.loadEvents("acct-2")).map(e => e.id)).toEqual(["e2", "e4"])
    expect(await store.paymentAccount("mv-4")).toBe("acct-2")
  })

  it("a unit for another account that arrives while a unit is running waits, it is not refused (journal adapter)", async () => {
    const clock = new ManualClock(NOW)
    const store = new InMemoryStorage(clock)
    let releaseA!: () => void
    const gateA = new Promise<void>(resolve => (releaseA = resolve))
    const unitA = store.withAccount("acct-1", async () => {
      await store.commit("acct-1", [mint("e1", "acct-1", "L", 100)])
      await gateA
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    // A is running; B's unit for ANOTHER account arrives now, from an
    // unrelated caller: the timing of the call is not what makes it nested,
    // so it waits on the connection's queue, never refused.
    const unitB = store.withAccount("acct-2", async () => {
      await store.commit("acct-2", [mint("e2", "acct-2", "M", 50)])
    })
    void unitB.catch(() => undefined)
    await new Promise<void>(resolve => setImmediate(resolve))
    // A's transaction is still open: nothing of B, and a reader outside A's
    // chain sees the committed journal only.
    expect((await store.loadEvents("acct-1")).map(e => e.id)).toEqual([])
    expect((await store.loadEvents("acct-2")).map(e => e.id)).toEqual([])
    releaseA()
    await Promise.all([unitA, unitB])
    expect((await store.loadEvents("acct-1")).map(e => e.id)).toEqual(["e1"])
    expect((await store.loadEvents("acct-2")).map(e => e.id)).toEqual(["e2"])
  })

  it("the transactional pair answers the same way, and its staged state is not visible outside the running unit's chain", async () => {
    const clock = new ManualClock(NOW)
    const store = new InMemoryTransactionalStore(clock)
    let releaseA!: () => void
    const gateA = new Promise<void>(resolve => (releaseA = resolve))
    const unitA = store.withAccount("acct-1", async () => {
      await store.commit("acct-1", [mint("e1", "acct-1", "L", 100)])
      await store.putPayment("mv-1", "acct-1")
      await gateA
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    const unitB = store.withAccount("acct-2", async () => {
      await store.commit("acct-2", [mint("e2", "acct-2", "M", 50)])
      await store.putPayment("mv-2", "acct-2")
    })
    void unitB.catch(() => undefined)
    await new Promise<void>(resolve => setImmediate(resolve))
    // A's transaction is still open: B has not run, and A's staged payment
    // link is visible only inside A's own chain.
    expect(await store.paymentAccount("mv-1")).toBeNull()
    expect((await store.loadEvents("acct-1")).map(e => e.id)).toEqual([])
    releaseA()
    await Promise.all([unitA, unitB])
    expect(await store.paymentAccount("mv-1")).toBe("acct-1")
    expect(await store.paymentAccount("mv-2")).toBe("acct-2")
    expect((await store.loadEvents("acct-1")).map(e => e.id)).toEqual(["e1"])
    expect((await store.loadEvents("acct-2")).map(e => e.id)).toEqual(["e2"])
  })
})
