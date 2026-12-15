import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { Pool } from "pg"
import type { WalletEvent } from "@agentproto/wallet"
import type { PeriodRecord } from "@agentproto/billing"
import { loadBillingManifest } from "@agentproto/billing/manifest"
import { createHolds } from "@agentproto/billing/spend"
import {
  holdsContractCases, storageContractCases, storeContractCases, transferContractCases, type ConformanceCase,
} from "@agentproto/billing/contract-tests"
import { billingConformanceCases, FakeSettlementProvider, InMemoryStorage, ManualClock, REFERENCE_MANIFEST } from "@agentproto/billing/testing"
import { applyMigrations } from "../migrations.js"
import { PostgresCapStore } from "../caps.js"
import { PostgresStoragePort } from "../storage.js"
import { PostgresBillingStateStore } from "../state.js"

const URL = process.env.BILLING_PG_URL ?? ""
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
// account_row stays: account_limit references it, and a row left behind is only a lock target
const TABLES = ["journal_entry", "lot", "open_reservation", "period", "access_grant", "payment", "deferred_fact", "cap_usage", "cap_guard"]

describe.skipIf(URL === "")("PostgresStoragePort and PostgresBillingStateStore on a real Postgres", () => {
  const schema = `adapter_${process.pid}`
  const clock = new ManualClock(NOW)
  // Two pools: two sides are two real connections to one database, the way two processes share a store.
  let pool!: Pool
  let pool2!: Pool
  const ports = () => ({ a: PostgresStoragePort.forPool(pool, { schema, clock }), b: PostgresStoragePort.forPool(pool2, { schema, clock }) })

  // Some cases build several "fresh" stores in one run and expect them independent (a second world beside the
  // first), as two in-memory instances are. A pool of schemas, emptied before each case, gives that on one database.
  const WORLDS = 8
  const worldSchemas = Array.from({ length: WORLDS }, (_, i) => `${schema}_w${i}`)
  let nextWorld = 0
  const resetWorlds = async () => {
    nextWorld = 0
    for (const w of worldSchemas) await pool.query(`TRUNCATE ${TABLES.map(t => `${w}.${t}`).join(", ")}`)
  }
  const freshWorld = (): PostgresStoragePort => {
    const w = worldSchemas[nextWorld++]
    if (w === undefined) throw new Error(`a case asked for more than ${WORLDS} fresh stores`)
    return PostgresStoragePort.forPool(pool, { schema: w, clock })
  }
  /** The `spend` helper the BILL cases look for on a storage: burn from the lots, oldest expiry first. */
  const withSpend = (storage: PostgresStoragePort) => Object.assign(storage, {
    async spend(accountId: string, asset: string, amount: number, id: string): Promise<void> {
      const now = clock.nowMs()
      let need = amount
      const events: WalletEvent[] = []
      const lots = (await storage.loadLots(accountId))
        .filter(l => l.asset === asset && !(l.expiresAt !== undefined && l.expiresAt <= now) && l.remaining - l.reserved > 0)
        .sort((x, y) => (x.expiresAt ?? Infinity) - (y.expiresAt ?? Infinity) || x.createdAt - y.createdAt)
      for (const l of lots) {
        if (need <= 0) break
        const take = Math.min(need, l.remaining - l.reserved)
        events.push({ id: `${id}:${l.id}`, accountId, kind: "burn", asset, partitionId: l.partitionId, restriction: l.restriction, amount: take, lotId: l.id, occurredAt: now })
        need -= take
      }
      if (need > 0) throw new Error(`cannot spend ${amount}, ${need} short`)
      await storage.commit(accountId, events)
    },
  })

  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 8 })
    pool2 = new Pool({ connectionString: URL, max: 8 })
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await applyMigrations(pool, { schema })
    for (const w of worldSchemas) {
      await pool.query(`DROP SCHEMA IF EXISTS ${w} CASCADE`)
      await applyMigrations(pool, { schema: w })
    }
  })
  afterAll(async () => {
    for (const w of worldSchemas) await pool.query(`DROP SCHEMA IF EXISTS ${w} CASCADE`)
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await Promise.all([pool.end(), pool2.end()])
  })
  beforeEach(async () => {
    clock.set(NOW)
    await pool.query(`TRUNCATE ${TABLES.map(t => `${schema}.${t}`).join(", ")}`)
  })

  const mint = (id: string, accountId: string, lotId: string, amount: number, over: Partial<WalletEvent> = {}): WalletEvent => ({
    id, accountId, kind: "mint", asset: "credits", partitionId: "main", restriction: [], amount, lotId, occurredAt: NOW, ...over,
  } as WalletEvent)
  const spend = (id: string, accountId: string, lotId: string, amount: number): WalletEvent => ({
    id, accountId, kind: "burn", asset: "credits", partitionId: "main", restriction: [], amount, lotId, occurredAt: NOW,
  })

  describe("the STORE-* storage contract, two connections", () => {
    const cases = storageContractCases({
      store: ports,
      clock,
      asset: "credits",
      caps: () => ({ a: new PostgresCapStore(pool, { schema }), b: new PostgresCapStore(pool2, { schema }) }),
    }) as ConformanceCase[]
    for (const c of cases) it(c.name, c.run)
  })

  describe("the hold engine contract over the Postgres journal", () => {
    for (const c of holdsContractCases({
      storage: () => ports().a,
      clock,
      engine: storage => createHolds({ storage, clock }, { asset: "credits" }),
      asset: "credits",
      engineFor: (storage, asset) => createHolds({ storage, clock }, { asset }),
    }) as ConformanceCase[]) it(c.name, c.run)
  })

  describe("the store (open reservations) contract over the Postgres journal", () => {
    for (const c of storeContractCases({
      storage: () => freshWorld(),
      clock,
      engine: storage => createHolds({ storage, clock }, { asset: "credits" }),
      asset: "credits",
    }) as ConformanceCase[]) {
      it(c.name, async () => {
        await resetWorlds()
        await c.run()
      })
    }
  })

  describe("the transfer contract (commitAcross)", () => {
    const manifest = loadBillingManifest(REFERENCE_MANIFEST, { strategies: [] })
    for (const c of transferContractCases({ stores: () => ({ storage: freshWorld() }), clock, manifest }) as ConformanceCase[]) {
      it(c.name, async () => {
        await resetWorlds()
        await c.run()
      })
    }
  })

  describe("the BILL conformance cases, journal and state on Postgres", () => {
    const provider = new FakeSettlementProvider(`whsec-${globalThis.crypto.randomUUID()}`, "fake")
    for (const c of billingConformanceCases({
      clock,
      provider,
      stores: () => {
        const storage = withSpend(freshWorld())
        return { storage, state: PostgresBillingStateStore.forPool(pool, { schema: worldSchemas[nextWorld - 1]!, storage }) }
      },
    }) as ConformanceCase[]) {
      it(c.name, async () => {
        await resetWorlds()
        await c.run()
      })
    }
  })

  describe("what the contract suites do not pin", () => {
    it("two units on one account, two connections, never interleave: a read-compute-write loses no update", async () => {
      const { a, b } = ports()
      await a.commit("acct", [mint("m", "acct", "L", 1000)])
      const draw = (port: PostgresStoragePort, n: number) => port.withAccount("acct", async () => {
        const have = await port.spendableBalance("acct", "credits")
        await new Promise(r => setTimeout(r, 25)) // a window in which an interleaving unit would read the same balance
        await port.commit("acct", [spend(`b${n}`, "acct", "L", 100)])
        return have
      })
      const seen = await Promise.all([draw(a, 1), draw(b, 2), draw(a, 3), draw(b, 4)])
      expect([...seen].sort((x, y) => y - x)).toEqual([1000, 900, 800, 700])
      expect(await a.spendableBalance("acct", "credits")).toBe(600)
    })

    it("a unit throwing writes nothing: journal and state land together or not at all", async () => {
      const storage = PostgresStoragePort.forPool(pool, { schema, clock })
      const state = PostgresBillingStateStore.forPool(pool, { schema, storage })
      const period: PeriodRecord = { id: "pay1", accountId: "acct", offerId: "o", startAt: 0, endAt: 1, interval: "month", graceMs: 0, status: "active", given: [], features: [] }
      await expect(storage.withAccount("acct", async () => {
        await storage.commit("acct", [mint("m", "acct", "L", 10)])
        await state.putPayment("pay1", "acct")
        await state.putPeriod({ ...period, given: [] })
        throw new Error("cut")
      })).rejects.toThrow("cut")
      expect(await storage.loadEvents("acct")).toEqual([])
      expect(await state.paymentAccount("pay1")).toBeNull()
      expect(await state.getPeriod("pay1")).toBeNull()
      await storage.withAccount("acct", async () => {
        await storage.commit("acct", [mint("m", "acct", "L", 10)])
        await state.putPeriod({ ...period, given: [] })
      })
      expect((await state.getPeriod("pay1"))?.status).toBe("active")
      expect(await storage.spendableBalance("acct", "credits")).toBe(10)
    })

    it("a refused commit inside a unit writes nothing and leaves the unit usable", async () => {
      const { a } = ports()
      await a.commit("acct", [mint("m", "acct", "L", 10)])
      await a.withAccount("acct", async () => {
        // 23514: the CHECK of the lot table refuses the draw below the floor
        await expect(a.commit("acct", [spend("over", "acct", "L", 11)])).rejects.toMatchObject({ code: "23514" })
        await a.commit("acct", [spend("ok", "acct", "L", 4)])
      })
      expect((await a.loadEvents("acct")).map(e => e.id)).toEqual(["m", "ok"])
      expect(await a.spendableBalance("acct", "credits")).toBe(6)
    })

    it("an event id writes once: a replayed commit is refused and changes neither the journal nor the lots", async () => {
      const { a } = ports()
      await a.commit("acct", [mint("m", "acct", "L", 10), spend("s", "acct", "L", 3)])
      // 23505: UNIQUE (account_id, id), an event writes once
      await expect(a.commit("acct", [spend("s", "acct", "L", 3)])).rejects.toMatchObject({ code: "23505" })
      expect((await a.loadEvents("acct")).map(e => e.id)).toEqual(["m", "s"])
      expect(await a.spendableBalance("acct", "credits")).toBe(7)
    })

    it("a key already written is found again by loadEventsByKey, so a replay writes nothing", async () => {
      const { a, b } = ports()
      const key = "pay:42"
      const run = (port: PostgresStoragePort) => port.withAccount("acct", async () => {
        if ((await port.loadEventsByKey("acct", key)).length > 0) return "replayed"
        await port.commit("acct", [mint("m:42", "acct", "L42", 5, { correlationId: key } as Partial<WalletEvent>)])
        return "applied"
      })
      const results = await Promise.all([run(a), run(b), run(a), run(b)])
      expect(results.filter(r => r === "applied")).toHaveLength(1)
      expect(await a.loadEvents("acct")).toHaveLength(1)
      expect(await a.spendableBalance("acct", "credits")).toBe(5)
    })

    it("conservation: the journal's fold equals the stored lots, after concurrent draws on several accounts", async () => {
      const { a, b } = ports()
      for (const acct of ["x", "y"]) await a.commit(acct, [mint(`m:${acct}`, acct, "L", 500)])
      await Promise.all(["x", "y"].flatMap(acct => [1, 2, 3, 4, 5].map(n => (n % 2 ? a : b).commit(acct, [spend(`s:${acct}:${n}`, acct, "L", 10 * n)]))))
      await a.commitAcross([{ accountId: "x", events: [spend("t:x", "x", "L", 20)] }, { accountId: "y", events: [mint("t:y", "y", "T", 20)] }])
      for (const acct of ["x", "y"]) {
        const events = await a.loadEvents(acct)
        const minted = events.filter(e => e.kind === "mint").reduce((n, e) => n + e.amount, 0)
        const burned = events.filter(e => e.kind === "burn").reduce((n, e) => n + e.amount, 0)
        const lots = await b.loadLots(acct)
        expect(lots.reduce((n, l) => n + l.remaining, 0)).toBe(minted - burned)
        expect(await b.spendableBalance(acct, "credits")).toBe(minted - burned)
      }
      const { rows } = await pool.query(`SELECT (SELECT COALESCE(SUM(remaining), 0) FROM ${schema}.lot)::int AS lots, (SELECT COALESCE(SUM(CASE WHEN payload->>'kind' = 'mint' THEN (payload->>'amount')::int ELSE -(payload->>'amount')::int END), 0) FROM ${schema}.journal_entry)::int AS journal`)
      expect(rows[0].lots).toBe(rows[0].journal)
    })

    it("keeps an absent floor, a null floor and a numeric floor distinct, and the creation order of the lots", async () => {
      const { a } = ports()
      await a.commit("acct", [
        mint("m1", "acct", "z-last-id-first-created", 5),
        mint("m2", "acct", "a-null", 0, { floor: null } as Partial<WalletEvent>),
        mint("m3", "acct", "b-short", 0, { floor: -50 } as Partial<WalletEvent>),
      ])
      const lots = await a.loadLots("acct")
      expect(lots.map(l => l.id)).toEqual(["z-last-id-first-created", "a-null", "b-short"])
      expect("floor" in lots[0]!).toBe(false)
      expect(lots[1]!.floor).toBeNull()
      expect(lots[2]!.floor).toBe(-50)
    })

    it("another account inside a unit is refused", async () => {
      const { a } = ports()
      await a.withAccount("acct", async () => {
        await expect(a.loadEvents("other")).rejects.toThrow(/another account/)
        await expect(a.commit("other", [mint("m", "other", "L", 1)])).rejects.toThrow(/another account/)
        await expect(a.withAccount("other", async () => 1)).rejects.toThrow(/another account/)
        await expect(a.commitAcross([{ accountId: "acct", events: [] }])).rejects.toThrow(/multi-account/)
      })
    })

    it("state: putPeriod replaces, listPeriods filters, deferred facts are idempotent and taken once", async () => {
      const state = PostgresBillingStateStore.forPool(pool, { schema })
      const p = (id: string, accountId: string, offerId: string): PeriodRecord => ({ id, accountId, offerId, startAt: 0, endAt: 1, interval: "month", graceMs: 0, status: "active", given: [0], features: ["f"] })
      await state.putPeriod({ ...p("p1", "a", "o1"), given: [0] })
      await state.putPeriod({ ...p("p2", "a", "o2"), given: [0] })
      await state.putPeriod({ ...p("p3", "b", "o1"), given: [0] })
      await state.putPeriod({ ...p("p1", "a", "o1"), given: [0], status: "closed" })
      expect((await state.getPeriod("p1"))?.status).toBe("closed")
      expect((await state.listPeriods({ accountId: "a" })).map(x => x.id)).toEqual(["p1", "p2"])
      expect((await state.listPeriods({ offerId: "o1" })).map(x => x.id)).toEqual(["p1", "p3"])
      expect(await state.listPeriods()).toHaveLength(3)
      const refund = { type: "refund", movement: "r1", rail: "x", paymentMovement: "pay", amountMinor: 1, at: 1 } as const
      const dispute = (status: "opened" | "won") => ({ type: "dispute", movement: "d1", rail: "x", paymentMovement: "pay", status, amountMinor: 1, currency: "EUR", at: 1 }) as const
      await state.deferFact("pay", refund)
      await state.deferFact("pay", refund)
      await state.deferFact("pay", dispute("opened"))
      await state.deferFact("pay", dispute("won"))
      const taken = await Promise.all([state.takeDeferred("pay"), state.takeDeferred("pay")])
      expect(taken.map(t => t.length).sort()).toEqual([0, 3])
      await state.putAccess({ id: "ac", accountId: "a", features: ["f"] })
      expect(await state.listAccess("a")).toEqual([{ id: "ac", accountId: "a", features: ["f"] }])
      await state.putPayment("pay", "a")
      await state.putPayment("pay", "a") // the same link again is a replay
      await expect(state.putPayment("pay", "b")).rejects.toThrow(/already linked to account a, not b/)
      expect(await state.paymentAccount("pay")).toBe("a")
    })

    it("A: a database error caught inside a unit does not turn into a success: the COMMIT that rolled back is an error", async () => {
      const { a } = ports()
      await expect(a.withAccount("acct", async () => {
        await a.commit("acct", [mint("m", "acct", "L", 10)])
        // a pg error outside commit(), caught by the unit, which then returns normally: the transaction is aborted
        await a.currentUnit()!.client.query("SELECT 1/0").catch(() => undefined)
        return "done"
      })).rejects.toThrow(/aborted inside the unit/)
      expect(await a.loadEvents("acct")).toEqual([])
      // the account is free for the next unit
      await a.withAccount("acct", async () => { await a.commit("acct", [mint("m", "acct", "L", 10)]) })
      expect(await a.spendableBalance("acct", "credits")).toBe(10)
    })

    it("B: an amount, expiry, floor or time outside the safe integers is refused before any write", async () => {
      const { a } = ports()
      const bad: Array<[string, Partial<WalletEvent>]> = [
        ["amount", { amount: 2 ** 53 }],
        ["amount", { amount: 1.5 }],
        ["amount", { amount: Number.NaN }],
        ["expiresAt", { expiresAt: 2 ** 60 } as Partial<WalletEvent>],
        ["floor", { floor: -(2 ** 53) } as Partial<WalletEvent>],
        ["occurredAt", { occurredAt: 1.5 }],
      ]
      for (const [field, over] of bad) {
        // the first event is valid: it must not land either
        await expect(a.commit("acct", [mint("ok", "acct", "L0", 1), mint("bad", "acct", "L1", 1, over)])).rejects.toThrow(new RegExp(`${field} is not a safe integer`))
      }
      expect(await a.loadEvents("acct")).toEqual([])
      expect(await a.loadLots("acct")).toEqual([])
      expect(await a.spendableBalance("acct", "credits")).toBe(0)
    })

    it("C: the guard judges each event, not the net of the commit: a burn on a held lot before its release is refused, the other order is accepted", async () => {
      const { a } = ports()
      const reserve = { ...mint("r", "acct", "L", 100), kind: "reserve" } as WalletEvent
      const release = { ...mint("rel", "acct", "L", 100), kind: "release" } as WalletEvent
      await a.commit("acct", [mint("m", "acct", "L", 100), reserve])
      // 0001's CHECKs are immediate: after the burn alone, reserved (100) > remaining - floor (0)
      await expect(a.commit("acct", [spend("b", "acct", "L", 100), release])).rejects.toMatchObject({ code: "23514" })
      expect((await a.loadEvents("acct")).map(e => e.id)).toEqual(["m", "r"])
      // the in-memory reference runs the same per-event guard (assertCommitGuard), so it refuses the same pattern
      const memory = new InMemoryStorage(clock)
      await memory.commit("acct", [mint("m", "acct", "L", 100), reserve])
      await expect(memory.commit("acct", [spend("b", "acct", "L", 100), release])).rejects.toMatchObject({ code: "overdraw" })
      // the hold engine never emits it: settle writes capture (remaining and reserved down together) and release
      await a.commit("acct", [release, spend("b", "acct", "L", 100)])
      expect((await a.loadLots("acct"))[0]).toMatchObject({ remaining: 0, reserved: 0 })
      const capture = { ...mint("c", "acct", "M", 40), kind: "capture" } as WalletEvent
      await a.commit("acct", [mint("m2", "acct", "M", 100), { ...mint("r2", "acct", "M", 100), kind: "reserve" } as WalletEvent])
      await a.commit("acct", [capture, { ...mint("rel2", "acct", "M", 60), kind: "release" } as WalletEvent])
      expect((await a.loadLots("acct")).find(l => l.id === "M")).toMatchObject({ remaining: 60, reserved: 0 })
    })

    it("E: two crossed multi-account commits (x to y and y to x) never deadlock", async () => {
      const { a, b } = ports()
      await a.commit("x", [mint("mx", "x", "LX", 10_000)])
      await a.commit("y", [mint("my", "y", "LY", 10_000)])
      const jobs: Promise<void>[] = []
      for (let i = 0; i < 20; i++) {
        jobs.push(a.commitAcross([{ accountId: "x", events: [spend(`x${i}`, "x", "LX", 1)] }, { accountId: "y", events: [mint(`yi${i}`, "y", `NY${i}`, 1)] }]))
        jobs.push(b.commitAcross([{ accountId: "y", events: [spend(`y${i}`, "y", "LY", 1)] }, { accountId: "x", events: [mint(`xi${i}`, "x", `NX${i}`, 1)] }]))
      }
      await Promise.all(jobs)
      expect(await a.spendableBalance("x", "credits")).toBe(10_000)
      expect(await a.spendableBalance("y", "credits")).toBe(10_000)
    })

    it("E: an open unit blocks a bare commit and a multi-account commit on the same account, which land after it ends", async () => {
      const { a, b } = ports()
      await a.commit("acct", [mint("m", "acct", "L", 100)])
      let open!: () => void
      const gate = new Promise<void>(r => (open = r))
      let entered!: () => void
      const inside = new Promise<void>(r => (entered = r))
      const unit = a.withAccount("acct", async () => {
        await a.commit("acct", [spend("in-unit", "acct", "L", 1)])
        entered()
        await gate
      })
      await inside
      const state = { bare: false, across: false }
      const bare = b.commit("acct", [spend("bare", "acct", "L", 2)]).then(() => { state.bare = true })
      const across = b.commitAcross([{ accountId: "acct", events: [spend("across", "acct", "L", 4)] }, { accountId: "z", events: [mint("z1", "z", "LZ", 1)] }]).then(() => { state.across = true })
      await new Promise(r => setTimeout(r, 200))
      expect(state).toEqual({ bare: false, across: false })
      expect((await pool2.query(`SELECT id FROM ${schema}.journal_entry WHERE account_id = 'acct' ORDER BY seq`)).rows.map(r => r.id)).toEqual(["m"])
      open()
      await Promise.all([unit, bare, across])
      expect((await a.loadEvents("acct")).map(e => e.id).slice(0, 2)).toEqual(["m", "in-unit"])
      expect(await a.spendableBalance("acct", "credits")).toBe(100 - 1 - 2 - 4)
    })

    it("E: conservation over every verb: the lots equal the journal fold, remaining and reserved, summed in SQL without a cast", async () => {
      const { a } = ports()
      const ev = (kind: string, id: string, lotId: string, amount: number, over: object = {}) => ({ ...mint(id, "acct", lotId, amount), kind, ...over }) as WalletEvent
      await a.commit("acct", [
        ev("mint", "m1", "L1", 1000),
        ev("convert_in", "ci", "L2", 500),
        ev("mint", "debt", "D", 0, { floor: -300 }),
        ev("burn", "b1", "L1", 100),
        ev("convert_out", "co", "L2", 50),
        ev("transfer", "t1", "L1", 25),
        ev("reserve", "r1", "L1", 200),
        ev("capture", "c1", "L1", 80),
        ev("release", "rel1", "L1", 20),
        ev("burn", "d1", "D", 200),
        ev("repay", "rp", "D", 150),
        ev("reserve", "r2", "L2", 10),
      ])
      const { rows } = await pool.query<{ remaining: string; reserved: string; jr: string; jh: string }>(
        `SELECT (SELECT COALESCE(SUM(remaining), 0) FROM ${schema}.lot WHERE account_id = 'acct')::text AS remaining,
                (SELECT COALESCE(SUM(reserved), 0) FROM ${schema}.lot WHERE account_id = 'acct')::text AS reserved,
                (SELECT COALESCE(SUM(CASE WHEN payload->>'kind' IN ('mint', 'convert_in', 'repay') THEN (payload->>'amount')::numeric
                                          WHEN payload->>'kind' IN ('burn', 'convert_out', 'transfer', 'capture') THEN -(payload->>'amount')::numeric
                                          ELSE 0 END), 0) FROM ${schema}.journal_entry WHERE account_id = 'acct')::text AS jr,
                (SELECT COALESCE(SUM(CASE WHEN payload->>'kind' = 'reserve' THEN (payload->>'amount')::numeric
                                          WHEN payload->>'kind' IN ('capture', 'release') THEN -(payload->>'amount')::numeric
                                          ELSE 0 END), 0) FROM ${schema}.journal_entry WHERE account_id = 'acct')::text AS jh`)
      expect(rows[0]!.remaining).toBe(rows[0]!.jr)
      expect(rows[0]!.reserved).toBe(rows[0]!.jh)
      // and the fold of the journal read back equals the stored lots
      const { fold } = await import("@agentproto/wallet")
      const folded = fold(await a.loadEvents("acct"), clock.nowMs()).map(l => [l.id, l.remaining, l.reserved])
      expect((await a.loadLots("acct")).map(l => [l.id, l.remaining, l.reserved])).toEqual(folded)
    })

    it("red first: without the lot constraints the floor guard is gone and STORE-FLOOR fails (the constraints are load-bearing)", async () => {
      const raw = `${schema}_raw`
      await pool.query(`DROP SCHEMA IF EXISTS ${raw} CASCADE`)
      await applyMigrations(pool, { schema: raw })
      try {
        const { rows } = await pool.query<{ conname: string }>(
          `SELECT conname FROM pg_constraint WHERE conrelid = '${raw}.lot'::regclass AND contype = 'c'`)
        for (const r of rows) await pool.query(`ALTER TABLE ${raw}.lot DROP CONSTRAINT "${r.conname}"`)
        const bare = (): { a: PostgresStoragePort; b: PostgresStoragePort } => ({
          a: PostgresStoragePort.forPool(pool, { schema: raw, clock }), b: PostgresStoragePort.forPool(pool2, { schema: raw, clock }),
        })
        const c = (storageContractCases({ store: bare, clock, asset: "credits" }) as ConformanceCase[]).find(x => x.name.startsWith("STORE-FLOOR"))!
        await expect(c.run()).rejects.toThrow(/one past the floor: the store accepted/)
      } finally {
        await pool.query(`DROP SCHEMA IF EXISTS ${raw} CASCADE`)
      }
    })
  })
})
