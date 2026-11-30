import { describe, expect, it, beforeEach } from "vitest"
import { fold, spendableBalance, type WalletEvent } from "@agentproto/wallet"
import type { StoragePort } from "@agentproto/wallet/ports"
import { createMemoryCapMeter, type CapEntry, type CapMeter } from "../spend/index.js"
import { storageContractCases, type StorageContractContext } from "../contract/index.js"
import { InMemoryStorage, InMemoryTransactionalStore, ManualClock, MemoryStore } from "../testing/index.js"

/**
 * The STORE-* storage contract cases of AIP-74's Storage section, played on the
 * reference adapter: memory, two connections over one MemoryStore. The red
 * half of the file is the point of the suite: each case is proven to FAIL on a
 * store that violates the guarantee it pins - a broken wrapper (or a
 * stand-in with no guard at all) per case, each failing exactly where the
 * guarantee lives.
 */

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
const ASSET = "credits"

/** The reference run: two connections over one shared MemoryStore, one cap meter backing both. */
function referenceCtx(clock: ManualClock): StorageContractContext {
  return {
    store: () => {
      const store = new MemoryStore()
      return { a: new InMemoryStorage(clock, { store }), b: new InMemoryStorage(clock, { store }) }
    },
    clock,
    asset: ASSET,
    caps: () => {
      // The memory meter keeps no connection state: the same object is the
      // shared backing seen from both connections.
      const meter = createMemoryCapMeter()
      return { a: meter, b: meter }
    },
  }
}

describe("storage contract (the reference memory adapter, two connections over one MemoryStore)", () => {
  const clock = new ManualClock(NOW)
  // One shared clock, rewound before every case: STORE-EXPIRY moves it, and no
  // case may find a "now" another case left behind.
  beforeEach(() => clock.set(NOW))
  for (const c of storageContractCases(referenceCtx(clock))) it(c.name, c.run)
})

// ── red first: a store that violates the guarantee fails the case ──────────

/** Wraps one method of the store, the way a broken adapter breaks one clause. */
function wrapMethod(inner: StoragePort, method: keyof StoragePort, over: (target: StoragePort) => (...args: never[]) => Promise<unknown>): StoragePort {
  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop === method) return over(target)
      return Reflect.get(target, prop, recv)
    },
  })
}

/** Refuses a mint of 0 (the violation of clause 7: a store MUST NOT refuse it). */
function refuseZeroMints(inner: StoragePort): StoragePort {
  return wrapMethod(inner, "commit", target => async (accountId: string, events: readonly WalletEvent[]) => {
    for (const e of events) if ((e.kind === "mint" || e.kind === "convert_in") && e.amount === 0) throw new Error("a mint of 0 is refused")
    return target.commit(accountId, events)
  })
}

/** Bounds a reserve by the lot's remaining instead of its capacity (the violation of clause 8). */
function boundByRemaining(inner: StoragePort): StoragePort {
  return wrapMethod(inner, "commit", target => async (accountId: string, events: readonly WalletEvent[]) => {
    if (events.some(e => e.kind === "reserve")) {
      const lots = await target.loadLots(accountId)
      for (const e of events) {
        if (e.kind !== "reserve") continue
        const lot = lots.find(l => l.id === e.lotId)
        if (lot && lot.remaining - lot.reserved - e.amount < 0) throw new Error("the reserve is refused: the lot has no remaining left")
      }
    }
    return target.commit(accountId, events)
  })
}

/** Applies only the first event of a multi-event commit, then dies (the violation of clause 2's all-or-nothing). */
function halfCommit(inner: StoragePort): StoragePort {
  return wrapMethod(inner, "commit", target => async (accountId: string, events: readonly WalletEvent[]) => {
    if (events.length <= 1) return target.commit(accountId, events)
    await target.commit(accountId, events.slice(0, 1))
    throw new Error("cut mid-commit")
  })
}

/** Reverses the journal on every other read (an unstable read, the violation of clause 5's faithful re-read). */
function reordering(inner: StoragePort): StoragePort {
  let flip = false
  return wrapMethod(inner, "loadEvents", target => async (accountId: string) => {
    const events = await target.loadEvents(accountId)
    const out = flip ? [...events].reverse() : events
    flip = !flip
    return out
  })
}

/** Drops a field of every event on the way out (the violation of clause 5: the store drops no field). */
function fieldDropping(inner: StoragePort): StoragePort {
  return wrapMethod(inner, "loadEvents", target => async (accountId: string) =>
    (await target.loadEvents(accountId)).map(e => ({ ...e, externalRef: undefined })))
}

/** Freezes the balance at the last write (the violation of clause 6: expiry is computed at the read). */
function staleBalances(inner: StoragePort): StoragePort {
  const cache = new Map<string, number>()
  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop === "spendableBalance") {
        return async (accountId: string, asset: string) => {
          const key = `${accountId}:${asset}`
          if (!cache.has(key)) cache.set(key, await target.spendableBalance(accountId, asset))
          return cache.get(key)!
        }
      }
      if (prop === "commit") {
        return async (accountId: string, events: readonly WalletEvent[]) => {
          const out = await target.commit(accountId, events)
          for (const key of [...cache.keys()]) if (key.startsWith(`${accountId}:`)) cache.delete(key)
          return out
        }
      }
      return Reflect.get(target, prop, recv)
    },
  })
}

/** A journal with no storage guard at all: every commit lands, whatever it would do to a lot. */
class UnguardedStore implements StoragePort {
  private journals = new Map<string, WalletEvent[]>()
  constructor(private readonly clock: ManualClock) {}
  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    return [...(this.journals.get(accountId) ?? [])]
  }
  async loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]> {
    return (await this.loadEvents(accountId)).filter(event => event.correlationId === key)
  }
  async loadLots(accountId: string) {
    return fold(await this.loadEvents(accountId), this.clock.nowMs())
  }
  async commit(accountId: string, events: readonly WalletEvent[]): Promise<void> {
    this.journals.set(accountId, [...(this.journals.get(accountId) ?? []), ...events])
  }
  async spendableBalance(accountId: string, asset: string) {
    return spendableBalance(await this.loadLots(accountId), asset, this.clock.nowMs())
  }
  async withAccount<T>(_accountId: string, unit: () => Promise<T>): Promise<T> {
    return unit()
  }
}

/** A multi-account commit that skips the lot-created-once check (the violation the port forbids on every write path). */
function acrossWithoutLotGuard(storage: InMemoryStorage, backing: MemoryStore): StoragePort {
  return new Proxy(storage, {
    get(target, prop, recv) {
      if (prop !== "commitAcross") return Reflect.get(target, prop, recv)
      return async (entries: ReadonlyArray<{ accountId: string; events: readonly WalletEvent[] }>) => {
        for (const { accountId, events } of entries) {
          const have = backing.journals.get(accountId) ?? []
          const ids = new Set(have.map(e => e.id))
          for (const e of events) if (ids.has(e.id)) throw new Error(`duplicate event id ${e.id}`)
          backing.apply(accountId, events)
        }
      }
    },
  })
}

/** A store whose commit lets a `repay` through unchecked (no STORE-REPAY-GUARD), every other event guarded as usual. */
function repayWithoutGuard(storage: InMemoryStorage, backing: MemoryStore): StoragePort {
  return new Proxy(storage, {
    get(target, prop, recv) {
      if (prop !== "commit") return Reflect.get(target, prop, recv)
      return async (accountId: string, events: readonly WalletEvent[]) => {
        if (events.some(e => e.kind === "repay")) backing.apply(accountId, events)
        else await target.commit(accountId, events)
      }
    },
  })
}

/** The classic non-atomic counter: read the table, yield, write the read plus this entry. Two concurrent adds, one lost. */
function lostUpdateMeter(): CapMeter {
  let entries = new Map<string, CapEntry>()
  return {
    async add(entry: CapEntry) {
      const snapshot = new Map(entries)
      await new Promise<void>(resolve => setImmediate(resolve))
      entries = new Map(snapshot).set(entry.key, entry)
    },
    has: async (key: string) => entries.has(key),
    async sum(q) {
      let total = 0
      for (const e of entries.values()) {
        if (e.at < q.since) continue
        if (q.accountId !== undefined && e.accountId !== q.accountId) continue
        if (q.categories && !q.categories.includes(e.categoryId)) continue
        if (q.excludeKey !== undefined && e.key === q.excludeKey) continue
        total += q.measure === "credits" ? e.credits : e.providerCost
      }
      return total
    },
  }
}

describe("storage contract, red first: each case fails on a store that violates its guarantee", () => {
  const clock = new ManualClock(NOW)
  beforeEach(() => clock.set(NOW))
  const run = (prefix: string, ctx: StorageContractContext) => {
    const c = storageContractCases(ctx).find(x => x.name.startsWith(prefix))
    if (!c) throw new Error(`no storage contract case starts with ${prefix}`)
    return c.run()
  }
  const ctx = (store: () => { a: StoragePort; b: StoragePort }, caps?: () => { a: CapMeter; b: CapMeter }): StorageContractContext =>
    ({ store, clock, asset: ASSET, ...(caps ? { caps } : {}) })
  /** The reference connections with one of them (or both) broken by a wrapper. */
  const broken = (wrap: (inner: StoragePort) => StoragePort, on: "a" | "b" | "both" = "a"): (() => { a: StoragePort; b: StoragePort }) => () => {
    const store = new MemoryStore()
    const a = new InMemoryStorage(clock, { store })
    const b = new InMemoryStorage(clock, { store })
    return { a: on === "b" ? a : wrap(a), b: on === "a" ? b : wrap(b) }
  }

  it("STORE-MINT-ZERO fails on a store that refuses a mint of 0", async () => {
    await expect(run("STORE-MINT-ZERO", ctx(broken(refuseZeroMints)))).rejects.toThrow(/a mint of 0 is refused/)
  })
  it("STORE-MINT-ZERO fails on a store whose multi-account commit recreates a lot", async () => {
    const acrossBroken = (): { a: StoragePort; b: StoragePort } => {
      const backing = new MemoryStore()
      const a = new InMemoryStorage(clock, { store: backing })
      return { a: acrossWithoutLotGuard(a, backing), b: new InMemoryStorage(clock, { store: backing }) }
    }
    await expect(run("STORE-MINT-ZERO", ctx(acrossBroken))).rejects.toThrow(/multi-account commit.*accepted what it must refuse/)
  })
  it("STORE-REPAY-GUARD fails on a store that lets a repay cross zero or hit a whole lot", async () => {
    const unguarded = (): { a: StoragePort; b: StoragePort } => {
      const backing = new MemoryStore()
      const a = new InMemoryStorage(clock, { store: backing })
      return { a: repayWithoutGuard(a, backing), b: new InMemoryStorage(clock, { store: backing }) }
    }
    await expect(run("STORE-REPAY-GUARD", ctx(unguarded))).rejects.toThrow(/accepted what it must refuse/)
  })
  it("STORE-REPAY-GUARD holds on the transactional reference store too, as the other reference stores", async () => {
    const tx = () => {
      const store = new InMemoryTransactionalStore(clock)
      return { a: store, b: store }
    }
    await run("STORE-REPAY-GUARD", ctx(tx))
    await run("STORE-COMP-COMMIT", ctx(tx))
  })
  it("STORE-COMP-COMMIT fails on a store that lets a repay past the debt through", async () => {
    const unguarded = (): { a: StoragePort; b: StoragePort } => {
      const backing = new MemoryStore()
      const a = new InMemoryStorage(clock, { store: backing })
      return { a: repayWithoutGuard(a, backing), b: new InMemoryStorage(clock, { store: backing }) }
    }
    await expect(run("STORE-COMP-COMMIT", ctx(unguarded))).rejects.toThrow(/accepted what it must refuse|compensation/)
  })
  it("STORE-RESERVE-SHORT fails on a store that bounds a reserve by the remaining", async () => {
    await expect(run("STORE-RESERVE-SHORT", ctx(broken(boundByRemaining)))).rejects.toThrow(/no remaining left/)
  })
  it("STORE-FLOOR fails on a store with no floor guard at all", async () => {
    const unguarded = () => {
      const store = new UnguardedStore(clock)
      return { a: store, b: store }
    }
    await expect(run("STORE-FLOOR", ctx(unguarded))).rejects.toThrow(/accepted what it must refuse/)
  })
  it("STORE-CUT fails on a store that half-applies a multi-event commit", async () => {
    await expect(run("STORE-CUT", ctx(broken(halfCommit)))).rejects.toThrow(/whole commit/)
  })
  it("STORE-REREAD fails on a store whose reads disagree", async () => {
    await expect(run("STORE-REREAD", ctx(broken(reordering)))).rejects.toThrow(/second read/)
  })
  it("STORE-ORIGIN fails on a store that drops a field of an event", async () => {
    await expect(run("STORE-ORIGIN", ctx(broken(fieldDropping, "b")))).rejects.toThrow(/read back through the other connection/)
  })
  it("STORE-EXPIRY fails on a store whose balances freeze at the last write", async () => {
    await expect(run("STORE-EXPIRY", ctx(broken(staleBalances)))).rejects.toThrow(/expiry is not computed at the read/)
  })
  it("STORE-CAP-COUNTER fails on a meter that loses a concurrent add", async () => {
    const lost = () => {
      const meter = lostUpdateMeter()
      return { a: meter, b: meter }
    }
    await expect(run("STORE-CAP-COUNTER", ctx(() => {
      const store = new MemoryStore()
      return { a: new InMemoryStorage(clock, { store }), b: new InMemoryStorage(clock, { store }) }
    }, lost))).rejects.toThrow(/a concurrent add was lost/)
  })
})
