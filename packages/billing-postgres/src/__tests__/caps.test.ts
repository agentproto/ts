import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool } from "pg"
import { capAdmissionContractCases } from "@agentproto/billing/contract-tests"
import type { ConformanceCase } from "@agentproto/billing/contract-tests"
import { capRequestHash } from "@agentproto/billing/spend"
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
