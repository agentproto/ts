import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool } from "pg"
import { applyMigrations } from "../migrations.js"
import type { BillingOverdraftStore } from "@agentproto/billing"
import { MemoryOverdraftStore } from "@agentproto/billing/testing"
import { PostgresOverdraftStore } from "../overdraft.js"

const URL = process.env.BILLING_PG_URL ?? ""

/** The R8 cases, run on every implementation of BillingOverdraftStore. */
function cases(make: () => Promise<BillingOverdraftStore>) {
  it("answers undefined when no limit was ever set", async () => {
    const s = await make()
    expect(await s.getAccountLimit("a1", "credits")).toBeUndefined()
    expect(await s.listAccountLimitHistory("a1", "credits")).toEqual([])
  })
  it("keeps 0 (prepaid), null (unlimited) and undefined (fallback) distinct", async () => {
    const s = await make()
    await s.appendAccountLimit("a2", "credits", { limit: 0, setAt: 1 })
    expect(await s.getAccountLimit("a2", "credits")).toBe(0)
    await s.appendAccountLimit("a2", "credits", { limit: null, setAt: 2 })
    expect(await s.getAccountLimit("a2", "credits")).toBeNull()
    await s.appendAccountLimit("a2", "credits", { limit: 500, setAt: 3, setBy: "ops", reason: "raise" })
    expect(await s.getAccountLimit("a2", "credits")).toBe(500)
    expect(await s.getAccountLimit("a2", "other")).toBeUndefined()
  })
  it("never replaces: every change is a new gap-free entry", async () => {
    const s = await make()
    for (const [i, limit] of [100, null, 0].entries()) await s.appendAccountLimit("a3", "credits", { limit, setAt: i })
    const h = await s.listAccountLimitHistory("a3", "credits")
    expect(h.map((e) => [e.seq, e.limit])).toEqual([[1, 100], [2, null], [3, 0]])
  })
  it("refuses a negative, fractional or non-finite limit", async () => {
    const s = await make()
    for (const bad of [-1, 1.5, Number.NaN, Infinity]) {
      await expect(s.appendAccountLimit("a4", "credits", { limit: bad, setAt: 1 })).rejects.toThrow(RangeError)
    }
    expect(await s.listAccountLimitHistory("a4", "credits")).toEqual([])
  })
}

describe("overdraft limit contract, memory", () => cases(async () => new MemoryOverdraftStore()))

describe.skipIf(URL === "")("overdraft limit contract, Postgres", () => {
  const schema = `r8_${process.pid}`
  let pool!: Pool
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 4 })
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await applyMigrations(pool, { schema })
  })
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  })
  const make = async () => new PostgresOverdraftStore(pool, { schema })
  cases(make)

  it("history is append only at the database", async () => {
    const s = await make()
    await s.appendAccountLimit("ao", "credits", { limit: 10, setAt: 1 })
    await expect(pool.query(`UPDATE ${schema}.account_limit SET amount = 99`)).rejects.toThrow(/append only/)
    await expect(pool.query(`DELETE FROM ${schema}.account_limit`)).rejects.toThrow(/append only/)
    await expect(pool.query(`TRUNCATE ${schema}.account_limit`)).rejects.toThrow(/append only/)
    expect(await s.getAccountLimit("ao", "credits")).toBe(10)
  })

  it("concurrent appends on one account serialize on the account lock: no gap, no duplicate", async () => {
    const s = await make()
    await Promise.all(Array.from({ length: 12 }, (_, i) => s.appendAccountLimit("cc", "credits", { limit: i, setAt: i })))
    const h = await s.listAccountLimitHistory("cc", "credits")
    expect(h.map((e) => e.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1))
  })

  it("a limit change waits for a running unit that holds the account row", async () => {
    const s = await make()
    const unit = await pool.connect()
    await unit.query("BEGIN")
    await unit.query(`INSERT INTO ${schema}.account_row (account_id) VALUES ('lk') ON CONFLICT DO NOTHING`)
    await unit.query(`SELECT 1 FROM ${schema}.account_row WHERE account_id = 'lk' FOR UPDATE`)
    let done = false
    const change = s.appendAccountLimit("lk", "credits", { limit: 5, setAt: 1 }).then(() => { done = true })
    await new Promise((r) => setTimeout(r, 300))
    expect(done).toBe(false)
    await unit.query("COMMIT")
    unit.release()
    await change
    expect(await s.getAccountLimit("lk", "credits")).toBe(5)
  })

  it("migrations replay without effect and 2 -> 3 applies only the new one", async () => {
    expect(await applyMigrations(pool, { schema })).toEqual([])
    const other = `${schema}_n`
    await pool.query(`DROP SCHEMA IF EXISTS ${other} CASCADE`)
    try {
      expect(await applyMigrations(pool, { schema: other, throughVersion: 2 })).toEqual([1, 2])
      expect(await applyMigrations(pool, { schema: other })).toEqual([3])
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${other} CASCADE`)
    }
  })
})
