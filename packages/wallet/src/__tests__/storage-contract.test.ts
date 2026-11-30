import { describe, it, expect } from "vitest"
import type { WalletEvent } from "../fold.js"
import type { AssetRef } from "../asset.js"
import { UNRESTRICTED } from "../restriction-lattice.js"
import { InMemoryStorage, MemoryStore } from "./in-memory-storage.js"

/**
 * The storage contract cases (STORE-*): what a conformant StoragePort adapter
 * must enforce at `commit` and `withAccount`, whatever backs it. The reference
 * adapter here is in-memory; the cases are written against the port's
 * documented contract, not against this adapter's implementation details. The
 * STORE-CONC cases play two connections over one shared backing store: the
 * per-account unit of work must serialize them, the only place a real store
 * can, since the engine's in-process queue stops at the process boundary.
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

  it("STORE-REPAY-GUARD: a repay settles a short lot up to zero, never past it, never a whole lot", async () => {
    const store = new InMemoryStorage(NOW)
    const acct = "acct-1"
    await store.commit(acct, [
      ev({ id: "d0", kind: "mint", lotId: "D", amount: 0, floor: null }),
      ev({ id: "d1", kind: "burn", lotId: "D", amount: 300 }),
      ev({ id: "w0", kind: "mint", lotId: "W", amount: 100 }),
    ])
    await store.commit(acct, [ev({ id: "r1", kind: "repay", lotId: "D", amount: 100 })])
    expect((await store.loadLots(acct)).find(l => l.id === "D")!.remaining).toBe(-200)
    await expect(store.commit(acct, [ev({ id: "r2", kind: "repay", lotId: "D", amount: 300 })])).rejects.toThrow(/pass above 0/)
    await expect(store.commit(acct, [ev({ id: "r3", kind: "repay", lotId: "W", amount: 1 })])).rejects.toThrow(/floor is not short/)
    await expect(store.commit(acct, [ev({ id: "r4", kind: "repay", lotId: "NOPE", amount: 1 })])).rejects.toThrow(/unknown lot/)
    await expect(
      store.commit(acct, [ev({ id: "r5", kind: "repay", lotId: "D", amount: 150 }), ev({ id: "r6", kind: "repay", lotId: "D", amount: 150 })]),
    ).rejects.toThrow(/pass above 0/)
    await store.commit(acct, [ev({ id: "r7", kind: "repay", lotId: "D", amount: 200 })])
    expect((await store.loadLots(acct)).find(l => l.id === "D")!.remaining).toBe(0)
  })

  it("STORE-KEY-LOOKUP: the events one key wrote, exactly, and the unit's staged writes are visible to it", async () => {
    const store = new InMemoryStorage(NOW)
    const acct = "acct-1"
    await store.commit(acct, [
      ev({ id: "m1", kind: "mint", lotId: "L", amount: 100 }),
      ev({ id: "b1", kind: "burn", lotId: "L", amount: 10, correlationId: "k" }),
      ev({ id: "b2", kind: "burn", lotId: "L", amount: 5, correlationId: "other" }),
      ev({ id: "b3", kind: "burn", lotId: "L", amount: 3 }),
    ])

    // Every event the key wrote, in occurrence order — and nothing else.
    expect((await store.loadEventsByKey(acct, "k")).map(e => e.id)).toEqual(["b1"])
    expect((await store.loadEventsByKey(acct, "other")).map(e => e.id)).toEqual(["b2"])
    // An event with no correlationId is never any key's answer.
    expect((await store.loadEventsByKey(acct, "b3")).length).toBe(0)
    // A key that wrote nothing answers empty, never a scan of the journal.
    expect(await store.loadEventsByKey(acct, "nobody")).toEqual([])
    // Exactness: the lookup agrees with a full read of the journal filtered
    // by the key — the journal's own record for one key, never a window.
    expect(await store.loadEventsByKey(acct, "k")).toEqual((await store.loadEvents(acct)).filter(e => e.correlationId === "k"))

    // Inside a unit the targeted read joins it: staged writes are visible.
    await store.withAccount(acct, async () => {
      await store.commit(acct, [ev({ id: "b4", kind: "burn", lotId: "L", amount: 2, correlationId: "k" })])
      expect((await store.loadEventsByKey(acct, "k")).map(e => e.id)).toEqual(["b1", "b4"])
    })
    expect((await store.loadEventsByKey(acct, "k")).map(e => e.id)).toEqual(["b1", "b4"])
    expect(await store.loadEventsByKey("acct-2", "k")).toEqual([])
  })

  // ── STORE-CONC: one unit of work per account, held across connections ──

  it("STORE-CONC: a unit per account serializes two connections on one account, and a unit that throws writes nothing", async () => {
    const db = new MemoryStore()
    const connA = new InMemoryStorage(NOW, { store: db })
    const connB = new InMemoryStorage(NOW, { store: db })
    const acct = "acct-1"
    await connA.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "L", amount: 100 })])

    const order: string[] = []
    let bUnit: Promise<void> | undefined
    const aDone = connA.withAccount(acct, async () => {
      order.push("A-start")
      // B's unit starts while A's runs. It must not interleave: the account is
      // taken, so B waits for A's unit to end.
      bUnit = connB.withAccount(acct, async () => {
        order.push("B-read:" + (await connB.loadEvents(acct)).length)
      })
      void bUnit.catch(() => undefined)
      // Yield so a broken adapter would let B in here.
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(order).toEqual(["A-start"])
      await connA.commit(acct, [ev({ id: "b1", kind: "burn", lotId: "L", amount: 30 })])
    })
    await aDone
    await bUnit
    // B ran only after A's unit, and read A's flushed write through its own connection.
    expect(order).toEqual(["A-start", "B-read:2"])
    expect((await connB.loadEvents(acct)).map(e => e.id)).toEqual(["m1", "b1"])

    // A failing unit writes nothing of what it staged.
    await expect(
      connB.withAccount(acct, async () => {
        await connB.commit(acct, [ev({ id: "x1", kind: "burn", lotId: "L", amount: 10 })])
        throw new Error("unit failed")
      }),
    ).rejects.toThrow(/unit failed/)
    expect((await connA.loadEvents(acct)).map(e => e.id)).toEqual(["m1", "b1"])

    // Re-entrant on the same account and connection: the inner unit joins the outer.
    await connA.withAccount(acct, async () => {
      await connA.withAccount(acct, async () => {
        await connA.commit(acct, [ev({ id: "b2", kind: "burn", lotId: "L", amount: 5 })])
      })
    })
    expect((await connA.loadEvents(acct)).map(e => e.id)).toEqual(["m1", "b1", "b2"])

    // A unit for another account inside a running unit is refused, not queued.
    await expect(
      connA.withAccount(acct, () => connA.withAccount("acct-2", () => Promise.resolve())),
    ).rejects.toThrow(/another account/)
  })

  it("STORE-CONC-SERIAL: two units for two different accounts on one connection run one at a time, never clobbering; across connections they run in parallel", async () => {
    const db = new MemoryStore()
    const connA = new InMemoryStorage(NOW, { store: db })
    const connB = new InMemoryStorage(NOW, { store: db })
    const acct1 = "acct-1"
    const acct2 = "acct-2"
    await connA.commit(acct1, [ev({ id: "m1", kind: "mint", lotId: "L", amount: 100 })])
    await connA.commit(acct2, [ev({ id: "m2", accountId: acct2, kind: "mint", lotId: "M", amount: 50 })])

    // Two units on two different accounts, started together on ONE
    // connection. One transaction at a time per connection: the second waits
    // for the running one, it never fails and never clobbers its scope, and
    // the two bodies never interleave.
    const order: string[] = []
    await Promise.all([
      connA.withAccount(acct1, async () => {
        order.push("u1-start")
        await connA.commit(acct1, [ev({ id: "a1", kind: "burn", lotId: "L", amount: 5 })])
        order.push("u1-end")
      }),
      connA.withAccount(acct2, async () => {
        order.push("u2-start")
        await connA.commit(acct2, [ev({ id: "a2", accountId: acct2, kind: "burn", lotId: "M", amount: 5 })])
        order.push("u2-end")
      }),
    ])
    expect(order).toEqual(["u1-start", "u1-end", "u2-start", "u2-end"])
    expect((await connA.loadEvents(acct1)).map(e => e.id)).toEqual(["m1", "a1"])
    expect((await connA.loadEvents(acct2)).map(e => e.id)).toEqual(["m2", "a2"])

    // The wait is per connection, not global: while A's connection holds a
    // unit open on one account, ANOTHER connection's unit on a different
    // account runs and lands in parallel (what a pool-backed adapter does
    // with its own connections).
    let releaseA!: () => void
    const gateA = new Promise<void>(resolve => (releaseA = resolve))
    const unitA = connA.withAccount(acct1, async () => {
      await gateA
      await connA.commit(acct1, [ev({ id: "a3", kind: "burn", lotId: "L", amount: 7 })])
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    await connB.withAccount(acct2, async () => {
      await connB.commit(acct2, [ev({ id: "b2", accountId: acct2, kind: "burn", lotId: "M", amount: 9 })])
    })
    expect((await connB.loadEvents(acct2)).map(e => e.id)).toEqual(["m2", "a2", "b2"])
    expect((await connB.loadEvents(acct1)).map(e => e.id)).toEqual(["m1", "a1"])
    releaseA()
    await unitA
    expect((await connB.loadEvents(acct1)).map(e => e.id)).toEqual(["m1", "a1", "a3"])
  })

  it("STORE-CONC-SERIAL-LATE: a unit for another account that arrives while a unit is running waits for it, it is not refused", async () => {
    const db = new MemoryStore()
    const connA = new InMemoryStorage(NOW, { store: db })
    const connB = new InMemoryStorage(NOW, { store: db })
    let releaseA!: () => void
    const gateA = new Promise<void>(resolve => (releaseA = resolve))
    const unitA = connA.withAccount("acct-1", async () => {
      await connA.commit("acct-1", [ev({ id: "a1", kind: "mint", lotId: "L", amount: 100 })])
      await gateA
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    // A's unit is running on this connection; B's unit for ANOTHER account
    // arrives now, from an unrelated caller. The timing of a call is not what
    // makes it nested: it must WAIT, not be refused as a nested write.
    const unitB = connA.withAccount("acct-2", async () => {
      await connA.commit("acct-2", [ev({ id: "b1", accountId: "acct-2", kind: "mint", lotId: "M", amount: 50 })])
    })
    void unitB.catch(() => undefined)
    await new Promise<void>(resolve => setImmediate(resolve))
    // Nothing of B yet: A's transaction still holds the connection, and a
    // reader outside A's chain sees the committed journals only.
    expect(await connA.loadEvents("acct-2")).toEqual([])
    expect((await connB.loadEvents("acct-1")).map(e => e.id)).toEqual([])
    releaseA()
    await Promise.all([unitA, unitB])
    expect((await connB.loadEvents("acct-1")).map(e => e.id)).toEqual(["a1"])
    expect((await connB.loadEvents("acct-2")).map(e => e.id)).toEqual(["b1"])
    // A genuinely nested unit for another account, called from inside the
    // running unit's own chain, is still refused: a unit writes one account.
    await expect(
      connA.withAccount("acct-1", () => connA.withAccount("acct-2", () => Promise.resolve())),
    ).rejects.toThrow(/another account/)
  })

  it("STORE-CONC-COMMIT: a bare commit on another connection waits for the running unit of the same account", async () => {
    const db = new MemoryStore()
    const connA = new InMemoryStorage(NOW, { store: db })
    const connB = new InMemoryStorage(NOW, { store: db })
    const acct = "acct-1"
    await connA.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "L", amount: 100 })])

    let commitB: Promise<void> | undefined
    await connA.withAccount(acct, async () => {
      // B's bare commit races the unit: the account is taken, so it waits.
      commitB = connB.commit(acct, [ev({ id: "cb", kind: "burn", lotId: "L", amount: 5 })])
      void commitB.catch(() => undefined)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect((await connA.loadEvents(acct)).map(e => e.id)).toEqual(["m1"])
      await connA.commit(acct, [ev({ id: "ab", kind: "burn", lotId: "L", amount: 7 })])
    })
    await commitB!
    // The unit's write landed first, the bare commit after it, in order.
    expect((await connB.loadEvents(acct)).map(e => e.id)).toEqual(["m1", "ab", "cb"])
    expect((await connB.loadLots(acct)).find(l => l.id === "L")!.remaining).toBe(88)
  })

  it("STORE-CONC-ACROSS: a multi-account commit waits for the unit running on any account it touches, and lands on all of them or none", async () => {
    const db = new MemoryStore()
    const connA = new InMemoryStorage(NOW, { store: db })
    const connB = new InMemoryStorage(NOW, { store: db })
    const acct = "acct-1"
    const other = "acct-2"
    await connA.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "L", amount: 100 })])
    await connB.commit(other, [ev({ id: "m2", accountId: other, kind: "mint", lotId: "M", amount: 50 })])

    let across: Promise<void> | undefined
    await connA.withAccount(acct, async () => {
      // The multi-account commit names the unit's account among its legs: the
      // one per-account serialization makes it wait, exactly like a bare
      // commit. It cannot land one leg inside the unit's window and the other
      // outside it.
      across = connB.commitAcross([
        { accountId: other, events: [ev({ id: "x1", accountId: other, kind: "burn", lotId: "M", amount: 5 })] },
        { accountId: acct, events: [ev({ id: "x2", kind: "burn", lotId: "L", amount: 7 })] },
      ])
      void across.catch(() => undefined)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect((await connA.loadEvents(acct)).map(e => e.id)).toEqual(["m1"])
      await connA.commit(acct, [ev({ id: "ab", kind: "burn", lotId: "L", amount: 3 })])
    })
    await across!
    // Both legs landed after the unit, together: the other account's journal
    // took its leg at the same step, and the unit's own write landed first.
    expect((await connB.loadEvents(other)).map(e => e.id)).toEqual(["m2", "x1"])
    expect((await connB.loadEvents(acct)).map(e => e.id)).toEqual(["m1", "ab", "x2"])

    // A multi-account commit inside a running unit of the SAME connection is
    // refused, like any other write for an account the unit does not hold.
    // Across connections nothing needs refusing here: the per-account lock
    // serializes what names the unit's account (pinned above), and what names
    // only other accounts does not touch the unit at all.
    await expect(
      connA.withAccount(acct, () => connA.commitAcross([{ accountId: other, events: [ev({ id: "y1", accountId: other, kind: "burn", lotId: "M", amount: 1 })] }])),
    ).rejects.toThrow(/unit is open/)
    expect((await connB.loadEvents(other)).map(e => e.id)).toEqual(["m2", "x1"])
  })

  it("STORE-CONC-VERSION: a moved journal version re-runs the unit body, which lands exactly once; exhausted retries throw and write nothing", async () => {
    const db = new MemoryStore()
    const connA = new InMemoryStorage(NOW, { store: db, unitMode: "version" })
    const connB = new InMemoryStorage(NOW, { store: db })
    const acct = "acct-1"
    await connA.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "L", amount: 100 })])

    let attempts = 0
    const out = await connA.withAccount(acct, async () => {
      attempts++
      // The version mode holds no lock while the body runs, so another
      // connection can commit here. The first attempt is then stale and must
      // be re-run; the second lands.
      if (attempts === 1) await connB.commit(acct, [ev({ id: "bc", kind: "burn", lotId: "L", amount: 5 })])
      await connA.commit(acct, [ev({ id: "ac", kind: "burn", lotId: "L", amount: 30 })])
      return attempts
    })
    expect(attempts).toBe(2)
    expect(out).toBe(2)
    expect((await connB.loadEvents(acct)).map(e => e.id)).toEqual(["m1", "bc", "ac"])

    // Retries exhausted: the unit throws and nothing it staged lands.
    const db2 = new MemoryStore()
    const racer = new InMemoryStorage(NOW, { store: db2 })
    const unit = new InMemoryStorage(NOW, { store: db2, unitMode: "version", maxRetries: 2 })
    await racer.commit(acct, [ev({ id: "m1", kind: "mint", lotId: "L", amount: 100 })])
    let tries = 0
    await expect(
      unit.withAccount(acct, async () => {
        tries++
        // Moves the version on every attempt, so no attempt can win.
        await racer.commit(acct, [ev({ id: `r${tries}`, kind: "burn", lotId: "L", amount: 1 })])
        await unit.commit(acct, [ev({ id: "u1", kind: "burn", lotId: "L", amount: 1 })])
      }),
    ).rejects.toThrow(/retries/)
    expect(tries).toBe(3)
    const ids = (await racer.loadEvents(acct)).map(e => e.id)
    expect(ids.filter(id => id === "u1")).toEqual([])
    expect(ids.filter(id => id.startsWith("r"))).toEqual(["r1", "r2", "r3"])
  })
})
