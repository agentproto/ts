import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import type { ConformanceCase } from "../testing/conformance.js"
import { ManualClock } from "../testing/index.js"
import { storageContractCases, type StorageContractContext } from "../contract/index.js"
import { pgStoreHarness, type PgStoreHarness } from "./pg-store.js"

/**
 * The STORE-* storage contract cases on the real thing: a Postgres database,
 * two connections over it, the table constraints of annex C as the guard. The
 * memory reference adapter folds and checks in JavaScript, so it can never see
 * a CHECK constraint refuse a write; this run is the one that proves the
 * database itself keeps the clauses.
 *
 * Skipped unless `BILLING_PG_URL` points at a reachable database (the CI job
 * provisions one); the second half plays the suite against a schema created
 * WITHOUT the lot CHECK constraints and proves the cases fail on it - the
 * constraints are load-bearing, not decorative.
 */

const URL = process.env.BILLING_PG_URL ?? ""
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)

describe.skipIf(URL === "")("storage contract on real Postgres, two connections over one database", () => {
  const clock = new ManualClock(NOW)
  let store!: PgStoreHarness
  const ctx: StorageContractContext = {
    store: () => store.connect(),
    clock,
    asset: "credits",
    caps: () => store.caps(),
  }

  beforeAll(async () => {
    store = await pgStoreHarness(URL, clock, { constraints: true })
  })
  beforeEach(() => clock.set(NOW))
  afterAll(async () => {
    await store.close()
  })

  for (const c of storageContractCases(ctx) as ConformanceCase[]) {
    it(c.name, async () => {
      await store.reset()
      await c.run()
    })
  }

  it("looks up one account's key in journal order and sees writes staged by its own unit", async () => {
    await store.reset()
    const { a, b } = store.connect()
    const mint = {
      id: "m1", accountId: "acct", kind: "mint", asset: "credits",
      partitionId: "credits:general", restriction: [], amount: 100,
      lotId: "L", occurredAt: NOW, correlationId: "key",
    } as const

    await a.commit("acct", [mint, { ...mint, id: "m2", lotId: "M", correlationId: "other" }])
    await a.commit("other", [{ ...mint, accountId: "other" }])
    const staged = { ...mint, id: "m3", lotId: "N" }
    await a.withAccount("acct", async () => {
      await a.commit("acct", [staged])
      expect(await a.loadEventsByKey("acct", "key")).toEqual([mint, staged])
      expect(await b.loadEventsByKey("acct", "key")).toEqual([mint])
    })
    expect(await b.loadEventsByKey("acct", "key")).toEqual([mint, staged])
    expect(await b.loadEventsByKey("acct", "missing")).toEqual([])
  })

  describe("red first: without the lot CHECK constraints the guard is gone, and the cases fail", () => {
    let raw!: PgStoreHarness
    const rawCtx: StorageContractContext = {
      store: () => raw.connect(),
      clock,
      asset: "credits",
      caps: () => raw.caps(),
    }
    const caseOf = (prefix: string): ConformanceCase => {
      const c = storageContractCases(rawCtx).find(x => x.name.startsWith(prefix))
      if (!c) throw new Error(`no storage contract case starts with ${prefix}`)
      return c
    }

    beforeAll(async () => {
      raw = await pgStoreHarness(URL, clock, { constraints: false })
    })
    afterAll(async () => {
      await raw.close()
    })

    it("STORE-FLOOR fails on a store whose lot table keeps no floor constraint", async () => {
      await raw.reset()
      await expect(caseOf("STORE-FLOOR").run()).rejects.toThrow(/accepted what it must refuse/)
    })
    it("STORE-RESERVE-SHORT fails on a store whose lot table keeps no capacity constraint", async () => {
      await raw.reset()
      await expect(caseOf("STORE-RESERVE-SHORT").run()).rejects.toThrow(/accepted what it must refuse/)
    })
  })
})
