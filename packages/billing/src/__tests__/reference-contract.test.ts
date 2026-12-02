/**
 * The exported contract suites a host runs over its own stores
 * (`storeConcurrencyContractCases`, `billingStateContractCases`,
 * `overdraftStoreContractCases`), played on the reference implementation
 * (`@agentproto/billing/reference`), then red first: each suite fails on a
 * store that breaks the guarantee it pins, so a host that passes it has the
 * guarantee and not just the method names.
 */
import { beforeEach, describe, expect, it } from "vitest"
import type { StoragePort } from "@agentproto/wallet/ports"
import {
  billingStateContractCases,
  overdraftStoreContractCases,
  storeConcurrencyContractCases,
  type ConformanceCase,
  type StoreConcurrencyContractContext,
} from "../contract/index.js"
import { InMemoryBillingState, InMemoryStorage, InMemoryTransactionalStore, MemoryOverdraftStore, MemoryStore } from "../reference/index.js"
import { ManualClock } from "../testing/index.js"
import type { BillingOverdraftStore, BillingStateStore } from "../ports.js"

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
const ASSET = "credits"

function concurrencyCtx(clock: ManualClock, over: Partial<StoreConcurrencyContractContext> = {}): StoreConcurrencyContractContext {
  return {
    store: () => {
      const store = new MemoryStore()
      return { a: new InMemoryStorage(clock, { store }), b: new InMemoryStorage(clock, { store }) }
    },
    clock,
    asset: ASSET,
    barrierMs: 50,
    transactional: () => {
      const s = new InMemoryTransactionalStore(clock)
      return { storage: s, state: s }
    },
    ...over,
  }
}

describe("the reference implementation passes the exported suites", () => {
  const clock = new ManualClock(NOW)
  beforeEach(() => clock.set(NOW))
  describe("STORE-CONC, two connections over one MemoryStore, the transactional pair for STORE-CONC-TX", () => {
    const cases = storeConcurrencyContractCases(concurrencyCtx(clock))
    it("carries every case, STORE-CONC-TX included", () => {
      expect(cases.map(c => c.name.split(" ")[0])).toEqual([
        "STORE-CONC-DEBITS", "STORE-CONC-SAME-KEY", "STORE-CONC-ACCOUNTS", "STORE-CONC-ISOLATION", "STORE-CONC-NESTED", "STORE-CONC-TX",
      ])
    })
    for (const c of cases) it(c.name, c.run)
  })
  describe("STATE, InMemoryBillingState", () => {
    for (const c of billingStateContractCases({ state: () => new InMemoryBillingState() })) it(c.name, c.run)
  })
  describe("STATE, InMemoryTransactionalStore", () => {
    for (const c of billingStateContractCases({ state: () => new InMemoryTransactionalStore(clock) })) it(c.name, c.run)
  })
  describe("OVERDRAFT-STORE, MemoryOverdraftStore", () => {
    for (const c of overdraftStoreContractCases({ store: () => new MemoryOverdraftStore() })) it(c.name, c.run)
  })
})

// ── red first ───────────────────────────────────────────────────────────

const find = (cases: ConformanceCase[], prefix: string): ConformanceCase => {
  const c = cases.find(x => x.name.startsWith(`${prefix} `))
  if (!c) throw new Error(`no case ${prefix}`)
  return c
}

/** A store whose unit is a no-op: the body runs, its writes go out as bare commits, nothing serializes the read-compute-write. */
function noUnit(inner: StoragePort): StoragePort {
  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop === "withAccount") return async <T>(_accountId: string, unit: () => Promise<T>): Promise<T> => unit()
      const v = Reflect.get(target, prop, recv)
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  })
}

/** Reads every record back with its keys in reverse order, the way a JSONB column may hand them back. */
function reordering(inner: InMemoryBillingState): BillingStateStore {
  const flip = <T,>(v: T): T => (v !== null && typeof v === "object" && !Array.isArray(v) ? (Object.fromEntries(Object.entries(v).reverse()) as T) : v)
  return {
    putPeriod: p => inner.putPeriod(p),
    getPeriod: async id => flip(await inner.getPeriod(id)),
    listPeriods: async f => (await inner.listPeriods(f)).map(flip),
    putPayment: (m, a) => inner.putPayment(m, a),
    paymentAccount: m => inner.paymentAccount(m),
    putAccess: x => inner.putAccess(x),
    getAccess: async id => flip(await inner.getAccess(id)),
    listAccess: async a => (await inner.listAccess(a)).map(flip),
    deferFact: (m, f) => inner.deferFact(m, f),
    takeDeferred: async m => (await inner.takeDeferred(m)).map(flip),
  }
}

describe("the suites compare what a store reads back, not its key order", () => {
  for (const c of billingStateContractCases({ state: () => reordering(new InMemoryBillingState()) })) it(c.name, c.run)
})

describe("red first: each suite fails on a store that breaks what it pins", () => {
  const clock = new ManualClock(NOW)
  beforeEach(() => clock.set(NOW))
  const unserialized = concurrencyCtx(clock, {
    store: () => {
      const store = new MemoryStore()
      return { a: noUnit(new InMemoryStorage(clock, { store })), b: noUnit(new InMemoryStorage(clock, { store })) }
    },
  })

  it("STORE-CONC-DEBITS fails on a store that does not serialize the unit: the stale plan is refused by the guard", async () => {
    await expect(find(storeConcurrencyContractCases(unserialized), "STORE-CONC-DEBITS").run()).rejects.toThrow(/both debits must answer/)
  })

  it("STORE-CONC-SAME-KEY fails on a store that does not serialize the unit", async () => {
    await expect(find(storeConcurrencyContractCases(unserialized), "STORE-CONC-SAME-KEY").run()).rejects.toThrow(/both calls must answer|one charge and one replay/)
  })

  it("STORE-CONC-ACCOUNTS fails on a store whose unit is not all or nothing", async () => {
    await expect(find(storeConcurrencyContractCases(unserialized), "STORE-CONC-ACCOUNTS").run()).rejects.toThrow(/the failing unit's account/)
  })

  it("STORE-CONC-ISOLATION fails on a store whose unit writes straight through", async () => {
    await expect(find(storeConcurrencyContractCases(unserialized), "STORE-CONC-ISOLATION").run()).rejects.toThrow(/a reader outside the unit saw/)
  })

  it("STORE-CONC-NESTED fails on a store that lets a unit write another account", async () => {
    await expect(find(storeConcurrencyContractCases(unserialized), "STORE-CONC-NESTED").run()).rejects.toThrow(/another account inside a running unit was accepted/)
  })

  it("STORE-CONC-TX fails on a state store that does not join the journal's transaction", async () => {
    const split = concurrencyCtx(clock, { transactional: () => ({ storage: new InMemoryStorage(clock), state: new InMemoryBillingState() }) })
    await expect(find(storeConcurrencyContractCases(split), "STORE-CONC-TX").run()).rejects.toThrow(/after the cut/)
  })

  it("STATE-DEFERRED fails on a state that keeps a fact twice", async () => {
    const doubling = (): BillingStateStore => {
      const inner = new InMemoryBillingState()
      let n = 0
      return Object.assign(Object.create(inner) as InMemoryBillingState, {
        deferFact: (movement: string, fact: Parameters<NonNullable<BillingStateStore["deferFact"]>>[1]) => inner.deferFact(movement, { ...fact, movement: `${fact.movement}#${n++}` }),
        takeDeferred: (movement: string) => inner.takeDeferred(movement),
      })
    }
    await expect(find(billingStateContractCases({ state: doubling }), "STATE-DEFERRED").run()).rejects.toThrow(/handed out once/)
  })

  it("OVERDRAFT-STORE fails on a log that replaces instead of appending", async () => {
    const replacing = (): BillingOverdraftStore => {
      const inner = new MemoryOverdraftStore()
      return {
        getAccountLimit: (a, asset) => inner.getAccountLimit(a, asset),
        appendAccountLimit: async (a, asset, entry) => {
          const row = await inner.appendAccountLimit(a, asset, entry)
          return { ...row, seq: 1 }
        },
        listAccountLimitHistory: async (a, asset) => (await inner.listAccountLimitHistory(a, asset)).slice(-1).map(e => ({ ...e, seq: 1 })),
      }
    }
    const c = overdraftStoreContractCases({ store: replacing }).find(x => x.name.includes("never replaces"))!
    await expect(c.run()).rejects.toThrow(/the history/)
  })
})
