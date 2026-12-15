import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool } from "pg"
import { capAdmissionContractCases, capSettlementContractCases } from "@agentproto/billing/contract-tests"
import type { ConformanceCase } from "@agentproto/billing/contract-tests"
import { capRequestHash, type CapAdmission } from "@agentproto/billing/spend"
import { applyMigrations } from "../migrations.js"
import { PostgresCapStore } from "../caps.js"

const URL = process.env.BILLING_PG_URL ?? ""

describe.skipIf(URL === "")("cap admission on Postgres, two connections", () => {
  const schema = `cap_${process.pid}`
  let pool!: Pool
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 8 })
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await applyMigrations(pool, { schema })
  })
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  })

  // Two stores over TWO pools, so the two sides are two real connections to one database.
  let pool2!: Pool
  beforeAll(() => { pool2 = new Pool({ connectionString: URL, max: 8 }) })
  afterAll(async () => { await pool2.end() })

  for (const c of capAdmissionContractCases({
    caps: () => {
      // a fresh backing per case: empty the tables
      return { a: new PostgresCapStore(pool, { schema }), b: new PostgresCapStore(pool2, { schema }) }
    },
  }) as ConformanceCase[]) {
    it(c.name, async () => {
      await pool.query(`TRUNCATE ${schema}.cap_usage, ${schema}.cap_guard`)
      await c.run()
    })
  }

  for (const c of capSettlementContractCases({
    caps: () => ({ a: new PostgresCapStore(pool, { schema }), b: new PostgresCapStore(pool2, { schema }) }),
  }) as ConformanceCase[]) {
    it(c.name, async () => {
      await pool.query(`TRUNCATE ${schema}.cap_usage, ${schema}.cap_guard`)
      await c.run()
    })
  }

  it("migration 0007 keeps the rows of 0005 as settled, and refuses a state outside the three", async () => {
    const dev = `${schema}_m7`
    await pool.query(`DROP SCHEMA IF EXISTS ${dev} CASCADE`)
    try {
      await applyMigrations(pool, { schema: dev, throughVersion: 6 })
      await pool.query(`INSERT INTO ${dev}.cap_usage (action_key, request_hash, acting_account_id, category_id, admitted_at, credits, provider_cost) VALUES ('old', '${"a".repeat(64)}', 'x', 'llm', now(), 1, 1)`)
      expect(await applyMigrations(pool, { schema: dev })).toEqual([7])
      const { rows } = await pool.query(`SELECT state FROM ${dev}.cap_usage WHERE action_key = 'old'`)
      expect(rows[0]).toEqual({ state: "settled" })
      await expect(pool.query(`UPDATE ${dev}.cap_usage SET state = 'half' WHERE action_key = 'old'`)).rejects.toMatchObject({ code: "23514" })
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${dev} CASCADE`)
    }
  })

  it("stores the admission clock, exact to the millisecond, and reads the row back whole", async () => {
    await pool.query(`TRUNCATE ${schema}.cap_usage`)
    const s = new PostgresCapStore(pool, { schema })
    const at = Date.UTC(2026, 10, 20, 12, 0, 0, 123)
    const requestHash = await capRequestHash({ accountId: "a", categoryId: "llm", credits: 1.5, providerCost: 0.25 })
    await s.admit({ key: "t", accountId: "a", categoryId: "llm", at, credits: 1.5, providerCost: 0.25, requestHash, caps: [] })
    expect(await s.get("t")).toEqual({ key: "t", accountId: "a", categoryId: "llm", at, credits: 1.5, providerCost: 0.25, requestHash })
    const { rows } = await pool.query(`SELECT admitted_at, pg_typeof(credits)::text AS t FROM ${schema}.cap_usage`)
    expect(rows[0].t).toBe("numeric")
  })

  const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
  const finishesWithin = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), wait(ms).then(() => false)])
  const settled = async (p: Promise<unknown>, ms = 400) => {
    let done = false
    void p.then(() => { done = true }, () => { done = true })
    await wait(ms)
    return done
  }
  const adm = async (key: string, over: { accountId?: string; caps?: CapAdmission["caps"] } = {}): Promise<CapAdmission> => {
    const base = { accountId: "acct", categoryId: "llm", credits: 10, providerCost: 5 }
    return { key, at: Date.UTC(2026, 10, 20, 12), caps: [], ...base, ...over, requestHash: await capRequestHash({ ...base, ...(over.accountId ? { accountId: over.accountId } : {}) }) }
  }
  const platform10: CapAdmission["caps"][number] = { id: "plat", scope: "platform", measure: "credits", limit: 10, since: 0 }

  it("deterministic: a held platform guard blocks a platform admission and an add, not an admission with no cap", async () => {
    await pool.query(`TRUNCATE ${schema}.cap_usage, ${schema}.cap_guard`)
    await pool.query(`INSERT INTO ${schema}.cap_guard (scope) VALUES ('platform')`)
    const s = new PostgresCapStore(pool, { schema })
    const holder = await pool2.connect()
    try {
      await holder.query("BEGIN")
      await holder.query(`SELECT scope FROM ${schema}.cap_guard WHERE scope = 'platform' FOR UPDATE`)
      const blocked = s.admit(await adm("d1", { caps: [{ ...platform10, limit: 100 }] }))
      const added = s.add({ key: "d2", accountId: "acct", categoryId: "llm", at: Date.UTC(2026, 10, 20, 12), credits: 5, providerCost: 2 })
      const free = s.admit(await adm("d3"))
      expect(await finishesWithin(free, 2000)).toBe(true) // no shared scope: nothing to wait for (probed up to 2 s, slow runners)
      expect(await settled(blocked)).toBe(false)
      expect(await settled(added, 100)).toBe(false) // add takes part in the guards
      await holder.query("COMMIT")
      expect((await blocked).status).toBe("admitted")
      await added
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined)
      holder.release()
    }
  })

  it("the same key admitted in parallel by a connection with no shared guard is one decision, counted once", async () => {
    await pool.query(`TRUNCATE ${schema}.cap_usage, ${schema}.cap_guard`)
    const other = new PostgresCapStore(pool2, { schema })
    let fired = false
    // After X's existence check finds nothing, Y (no caps, so no shared guard) admits the same key and commits, before X reads its sum.
    const hooked = {
      query: pool.query.bind(pool),
      connect: async () => {
        const c = await pool.connect()
        const run = c.query.bind(c) as (...a: unknown[]) => Promise<{ rows: unknown[] }>
        ;(c as unknown as { query: unknown }).query = async (...args: unknown[]) => {
          const r = await run(...args)
          if (!fired && typeof args[0] === "string" && args[0].includes("WHERE action_key = $1") && r.rows.length === 0) {
            fired = true
            await other.admit(await adm("same-key"))
          }
          return r
        }
        return c
      },
    } as unknown as Pool
    const x = new PostgresCapStore(hooked, { schema })
    const result = await x.admit(await adm("same-key", { caps: [{ id: "acct-10", scope: "account", measure: "credits", limit: 10, since: 0 }] }))
    expect(fired).toBe(true)
    expect(result).toMatchObject({ status: "admitted", replayed: true }) // not refused by its own key counted twice
    expect(await x.sum({ measure: "credits", since: 0 })).toBe(10)
  })

  it("applies the whole chain 0000 to 0007 in table prefix mode, indexes and tables renamed, and the stores work on it", async () => {
    const pre = `${schema}_pre`
    await pool.query(`DROP SCHEMA IF EXISTS ${pre} CASCADE`)
    await pool.query(`CREATE SCHEMA ${pre}`)
    try {
      expect(await applyMigrations(pool, { schema: pre, tablePrefix: "p_" })).toEqual([1, 2, 3, 4, 5, 6, 7])
      const tables = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = $1`, [pre])
      for (const t of ["p_cap_usage", "p_cap_guard", "p_account_limit", "p_schema_version"]) expect(tables.rows.map(r => r.tablename)).toContain(t)
      const indexes = await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname = $1`, [pre])
      for (const i of ["p_cap_usage_window_idx", "p_cap_usage_account_window_idx"]) expect(indexes.rows.map(r => r.indexname)).toContain(i)
      const s = new PostgresCapStore(pool, { schema: pre, tablePrefix: "p_" })
      expect((await s.admit(await adm("pre1", { caps: [platform10] }))).status).toBe("admitted")
      expect((await s.admit(await adm("pre2", { caps: [platform10] }))).status).toBe("refused")
      expect(await applyMigrations(pool, { schema: pre, tablePrefix: "p_" })).toEqual([])
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${pre} CASCADE`)
    }
  })

  it("holds under default_transaction_isolation = serializable and repeatable read (the snapshot is taken after the lock)", async () => {
    for (const level of ["serializable", "repeatable read"]) {
      await pool.query(`TRUNCATE ${schema}.cap_usage, ${schema}.cap_guard`)
      const strict = [0, 1].map(() => new Pool({ connectionString: URL, max: 4, options: `-c default_transaction_isolation=${level.replace(" ", "\\ ")}` }))
      try {
        const [a, b] = strict.map(p => new PostgresCapStore(p, { schema }))
        const results = await Promise.all(Array.from({ length: 6 }, async (_, i) => (i % 2 ? b! : a!).admit(await adm(`iso${level}${i}`, { caps: [{ ...platform10, id: "plat" }] }))))
        expect(results.filter(r => r.status === "admitted")).toHaveLength(1)
        expect(await a!.sum({ measure: "credits", since: 0 })).toBe(10)
      } finally {
        await Promise.all(strict.map(p => p.end()))
      }
    }
  })

  it("applyMigrations is replayable under default_transaction_isolation=serializable with two concurrent migrators", async () => {
    const dev = `${schema}_mig`
    await pool.query(`DROP SCHEMA IF EXISTS ${dev} CASCADE`)
    try {
      const strict = [0, 1].map(() => new Pool({ connectionString: URL, max: 4, options: `-c default_transaction_isolation=serializable` }))
      try {
        const results = await Promise.all(strict.map(p => applyMigrations(p, { schema: dev })))
        // The advisory lock serializes the two migrators: one applies the chain, the other replays nothing.
        expect(results.flat().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7])
        const versions = await pool.query(`SELECT version FROM ${dev}.schema_version ORDER BY version`)
        expect(versions.rows.map(r => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7])
      } finally {
        await Promise.all(strict.map(p => p.end()))
      }
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${dev} CASCADE`)
    }
  })

  it("refuses a request hash that does not cover the fields, on Postgres too", async () => {
    const s = new PostgresCapStore(pool, { schema })
    await expect(s.admit({ ...(await adm("bad")), requestHash: "f".repeat(64) })).rejects.toThrow(RangeError)
    expect(await s.get("bad")).toBeNull()
  })

  it("the table refuses a malformed hash and a negative measure", async () => {
    const insert = (hash: string, credits: string) => pool.query(
      `INSERT INTO ${schema}.cap_usage (action_key, request_hash, acting_account_id, category_id, admitted_at, credits, provider_cost) VALUES ('x' || random()::text, $1, 'a', 'c', now(), $2, 0)`,
      [hash, credits],
    )
    await expect(insert("nothex", "1")).rejects.toMatchObject({ code: "23514" })
    await expect(insert("a".repeat(64), "-1")).rejects.toMatchObject({ code: "23514" })
    await insert("a".repeat(64), "1")
  })
})
