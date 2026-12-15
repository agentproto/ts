import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
import { applyMigrations } from "../migrations.js"
import type { BillingOverdraftStore } from "@agentproto/billing"
import { FiatAssetLimitError, InvalidLimitAssetError } from "@agentproto/billing"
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
  it("keeps 0 (prepaid), the word unlimited and undefined (absent) distinct", async () => {
    const s = await make()
    await s.appendAccountLimit("a2", "credits", { limit: 0, setAt: 1, setBy: "t" })
    expect(await s.getAccountLimit("a2", "credits")).toBe(0)
    await s.appendAccountLimit("a2", "credits", { limit: "unlimited", setAt: 2, setBy: "t" })
    expect(await s.getAccountLimit("a2", "credits")).toBe("unlimited")
    await s.appendAccountLimit("a2", "credits", { limit: 500, setAt: 3, setBy: "ops", reason: "raise" })
    expect(await s.getAccountLimit("a2", "credits")).toBe(500)
    expect(await s.getAccountLimit("a2", "other")).toBeUndefined()
  })
  it("never replaces: every change is a new gap-free entry", async () => {
    const s = await make()
    for (const [i, limit] of ([100, "unlimited", 0] as const).entries()) await s.appendAccountLimit("a3", "credits", { limit, setAt: i, setBy: "t" })
    const h = await s.listAccountLimitHistory("a3", "credits")
    expect(h.map((e) => [e.seq, e.limit])).toEqual([[1, 100], [2, "unlimited"], [3, 0]])
  })
  it("refuses null, other words, negative, fractional, non-finite and beyond-safe limits", async () => {
    const s = await make()
    for (const bad of [null, "Unlimited", "null", "", -1, 1.5, Number.NaN, Infinity, 2 ** 53, "5"]) {
      await expect(s.appendAccountLimit("a4", "credits", { limit: bad as never, setAt: 1, setBy: "t" })).rejects.toThrow(RangeError)
    }
    expect(await s.listAccountLimitHistory("a4", "credits")).toEqual([])
  })
  it("removes the account tier by an entry, never by null; the history keeps it", async () => {
    const s = await make()
    await s.appendAccountLimit("rm", "credits", { limit: 50, setAt: 1, setBy: "t" })
    await s.appendAccountLimit("rm", "credits", { remove: true, setAt: 2, setBy: "t", reason: "back to the offer tier" })
    expect(await s.getAccountLimit("rm", "credits")).toBeUndefined()
    await s.appendAccountLimit("rm", "credits", { limit: "unlimited", setAt: 3, setBy: "t" })
    expect(await s.getAccountLimit("rm", "credits")).toBe("unlimited")
    const h = await s.listAccountLimitHistory("rm", "credits")
    expect(h.map((e) => [e.seq, e.limit])).toEqual([[1, 50], [2, undefined], [3, "unlimited"]])
    expect("limit" in h[1]!).toBe(false)
    await expect(s.appendAccountLimit("rm", "credits", { setAt: 4, setBy: "t" } as never)).rejects.toThrow(RangeError)
    await expect(s.appendAccountLimit("rm", "credits", { remove: true, limit: 1, setAt: 4, setBy: "t" } as never)).rejects.toThrow(RangeError)
  })
  it("normalises the asset by the one rule 22: prefix removed, ASCII upper case, one asset whatever the case", async () => {
    const s = await make()
    await s.appendAccountLimit("as", "APP_CREDITS", { limit: 10, setAt: 1, setBy: "t" })
    await s.appendAccountLimit("as", "aip://49/APP_CREDITS", { limit: "unlimited", setAt: 2, setBy: "t" })
    await s.appendAccountLimit("as", "APP_CREDITS", { limit: 5, setAt: 3, setBy: "t" })
    for (const a of ["APP_CREDITS", "aip://49/APP_CREDITS", "app_credits", "aip://49/app_credits", "App_Credits"]) {
      expect(await s.getAccountLimit("as", a)).toBe(5)
      const h = await s.listAccountLimitHistory("as", a)
      expect(h.map((e) => [e.seq, e.limit, e.asset])).toEqual([[1, 10, "APP_CREDITS"], [2, "unlimited", "APP_CREDITS"], [3, 5, "APP_CREDITS"]])
    }
    // app_credits, APP_CREDITS and aip://49/app_credits are ONE asset, one history (rule 22: case never tells two assets apart).
    await s.appendAccountLimit("as", "app_credits", { limit: 7, setAt: 4, setBy: "t" })
    expect(await s.getAccountLimit("as", "aip://49/APP_CREDITS")).toBe(7)
    expect((await s.listAccountLimitHistory("as", "APP_CREDITS")).map((e) => e.seq)).toEqual([1, 2, 3, 4])
  })
  it("refuses every line on a fiat asset, whatever its spelling, and writes nothing", async () => {
    const s = await make()
    const lines = [
      { limit: 100, setAt: 1, setBy: "t" },
      { limit: "unlimited" as const, setAt: 1, setBy: "t" },
      { remove: true as const, setAt: 1, setBy: "t" },
    ]
    for (const asset of ["EUR", "USD", "usd", "aip://49/usd", "aip://49/USD", "XXX", "gem", "GEM"]) {
      for (const line of lines) {
        await expect(s.appendAccountLimit("fi", asset, line)).rejects.toBeInstanceOf(FiatAssetLimitError)
      }
      expect(await s.listAccountLimitHistory("fi", asset)).toEqual([])
      expect(await s.getAccountLimit("fi", asset)).toBeUndefined()
    }
    await expect(s.appendAccountLimit("fi", "EUR", lines[0]!)).rejects.toMatchObject({ code: "FIAT_ASSET_LIMIT", asset: "EUR" })
  })
  it("refuses a ref that fails rule 22 on every call, and writes nothing: no Unicode case mapping, no trimming, one pattern", async () => {
    const s = await make()
    // `ı` (dotless i), `ſ` (long s), `ß`, `ﬁ` do not become ASCII letters: they fail the pattern instead of folding to a fiat form.
    const bad = ["ı", "ıxx", "ſxx", "uſd", "ßx", "ﬁx", "_X", "A", "A".repeat(81), "AIP://49/x", "AIP://49/USD", "APP-CREDITS", "APP:CREDITS", "APP/CREDITS", "APP_CREDITS\n", " APP", "ÀPP", "aip://49/aip://49/USD"]
    for (const asset of bad) {
      const line = { limit: 1, setAt: 1, setBy: "t" }
      await expect(s.appendAccountLimit("iv", asset, line)).rejects.toBeInstanceOf(InvalidLimitAssetError)
      await expect(s.appendAccountLimit("iv", asset, line)).rejects.toThrow(RangeError)
      await expect(s.getAccountLimit("iv", asset)).rejects.toBeInstanceOf(InvalidLimitAssetError)
      await expect(s.listAccountLimitHistory("iv", asset)).rejects.toBeInstanceOf(InvalidLimitAssetError)
    }
    await expect(s.appendAccountLimit("iv", "ıxx", { limit: 1, setAt: 1, setBy: "t" })).rejects.toMatchObject({ code: "INVALID_LIMIT_ASSET", asset: "ıxx" })
  })
  it("accepts the same lines on a non-fiat ref: APP_CREDITS, XP, G3M, GEM_X, APP_CREDITS2, APP_CREDITS_2, 3M", async () => {
    const s = await make()
    for (const asset of ["APP_CREDITS", "XP", "G3M", "GEM_X", "APP_CREDITS2", "APP_CREDITS_2", "3M"]) {
      await s.appendAccountLimit("nf", asset, { limit: 1, setAt: 1, setBy: "t" })
      await s.appendAccountLimit("nf", asset, { limit: "unlimited", setAt: 2, setBy: "t" })
      await s.appendAccountLimit("nf", asset, { remove: true, setAt: 3, setBy: "t" })
      expect((await s.listAccountLimitHistory("nf", asset)).map((e) => e.seq)).toEqual([1, 2, 3])
      expect(await s.getAccountLimit("nf", asset)).toBeUndefined()
    }
  })
  it("refuses an empty or blank asset, on every call", async () => {
    const s = await make()
    for (const asset of ["", "  ", "\t", "aip://49/", "aip://49/  ", " aip://49/ "]) {
      await expect(s.appendAccountLimit("em", asset, { limit: 1, setAt: 1, setBy: "t" })).rejects.toThrow(RangeError)
      await expect(s.getAccountLimit("em", asset)).rejects.toThrow(RangeError)
      await expect(s.listAccountLimitHistory("em", asset)).rejects.toThrow(RangeError)
    }
  })
  it("refuses remove: false", async () => {
    const s = await make()
    await expect(s.appendAccountLimit("rf", "credits", { remove: false, limit: 5, setAt: 1, setBy: "t" } as never)).rejects.toThrow(RangeError)
    await expect(s.appendAccountLimit("rf", "credits", { remove: false, setAt: 1, setBy: "t" } as never)).rejects.toThrow(RangeError)
    expect(await s.listAccountLimitHistory("rf", "credits")).toEqual([])
  })
  it("refuses a bad setAt and a missing author", async () => {
    const s = await make()
    for (const setAt of [1.5, Number.NaN, Infinity, 2 ** 60]) {
      await expect(s.appendAccountLimit("a5", "credits", { limit: 1, setAt, setBy: "t" })).rejects.toThrow(RangeError)
    }
    for (const setBy of ["", "  ", undefined as unknown as string]) {
      await expect(s.appendAccountLimit("a5", "credits", { limit: 1, setAt: 1, setBy })).rejects.toThrow(RangeError)
    }
    expect(await s.listAccountLimitHistory("a5", "credits")).toEqual([])
  })
  it("numbers each (account, asset) history on its own, 1..n", async () => {
    const s = await make()
    const put = (a: string, asset: string, limit: number) => s.appendAccountLimit(a, asset, { limit, setAt: 1, setBy: "t" })
    await put("m1", "credits", 1); await put("m1", "tokens", 1); await put("m1", "credits", 2); await put("m2", "credits", 9)
    await put("m1", "tokens", 2); await put("m1", "credits", 3)
    expect((await s.listAccountLimitHistory("m1", "credits")).map((e) => e.seq)).toEqual([1, 2, 3])
    expect((await s.listAccountLimitHistory("m1", "tokens")).map((e) => e.seq)).toEqual([1, 2])
    expect((await s.listAccountLimitHistory("m2", "credits")).map((e) => [e.seq, e.limit])).toEqual([[1, 9]])
    expect(await s.getAccountLimit("m1", "credits")).toBe(3)
  })
  it("returns the same shape whether or not an optional field was given", async () => {
    const s = await make()
    const row = await s.appendAccountLimit("n1", "credits", { limit: 1, setAt: 1, setBy: "t", reason: undefined })
    expect(Object.keys(row).sort()).toEqual(["accountId", "asset", "limit", "seq", "setAt", "setBy"])
    expect(Object.keys((await s.listAccountLimitHistory("n1", "credits"))[0]!).sort()).toEqual(Object.keys(row).sort())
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
  const make = async () => PostgresOverdraftStore.forPool(pool, { schema })
  cases(make)

  it("history is append only at the database", async () => {
    const s = await make()
    await s.appendAccountLimit("ao", "credits", { limit: 10, setAt: 1, setBy: "t" })
    await expect(pool.query(`UPDATE ${schema}.account_limit SET amount = 99`)).rejects.toThrow(/append only/)
    await expect(pool.query(`DELETE FROM ${schema}.account_limit`)).rejects.toThrow(/append only/)
    await expect(pool.query(`TRUNCATE ${schema}.account_limit`)).rejects.toThrow(/append only/)
    expect(await s.getAccountLimit("ao", "credits")).toBe(10)
  })

  it("concurrent appends on one account serialize on the account lock: no gap, no duplicate", async () => {
    const s = await make()
    await Promise.all(Array.from({ length: 12 }, (_, i) => s.appendAccountLimit("cc", "credits", { limit: i, setAt: i, setBy: "t" })))
    const h = await s.listAccountLimitHistory("cc", "credits")
    expect(h.map((e) => e.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1))
  })

  it("concurrent appends stay gap-free under default_transaction_isolation = serializable", async () => {
    const strict = new Pool({ connectionString: URL, max: 6, options: "-c default_transaction_isolation=serializable" })
    try {
      const s = PostgresOverdraftStore.forPool(strict, { schema })
      await Promise.all(Array.from({ length: 8 }, (_, i) => s.appendAccountLimit("iso", "credits", { limit: i, setAt: i, setBy: "t" })))
      expect((await s.listAccountLimitHistory("iso", "credits")).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    } finally {
      await strict.end()
    }
  })

  it("a limit change waits for a running unit that holds the account row", async () => {
    const s = await make()
    const unit = await pool.connect()
    await unit.query("BEGIN")
    await unit.query(`INSERT INTO ${schema}.account_row (account_id) VALUES ('lk') ON CONFLICT DO NOTHING`)
    await unit.query(`SELECT 1 FROM ${schema}.account_row WHERE account_id = 'lk' FOR UPDATE`)
    let done = false
    const change = s.appendAccountLimit("lk", "credits", { limit: 5, setAt: 1, setBy: "t" }).then(() => { done = true })
    await new Promise((r) => setTimeout(r, 300))
    expect(done).toBe(false)
    await unit.query("COMMIT")
    unit.release()
    await change
    expect(await s.getAccountLimit("lk", "credits")).toBe(5)
  })

  it("joins a running unit: ROLLBACK leaves nothing, COMMIT keeps one row, a concurrent pool append waits", async () => {
    const pooled = await make()
    const client = await pool.connect()
    try {
      await client.query("BEGIN")
      const inUnit = PostgresOverdraftStore.forUnit(client, "un", { schema })
      await inUnit.appendAccountLimit("un", "credits", { limit: 7, setAt: 1, setBy: "t" })
      expect(await inUnit.getAccountLimit("un", "credits")).toBe(7)
      expect(await pooled.getAccountLimit("un", "credits")).toBeUndefined()
      await client.query("ROLLBACK")
      expect(await pooled.listAccountLimitHistory("un", "credits")).toEqual([])

      await client.query("BEGIN")
      await inUnit.appendAccountLimit("un", "credits", { limit: 8, setAt: 2, setBy: "t" })
      let done = false
      const outside = pooled.appendAccountLimit("un", "credits", { limit: 9, setAt: 3, setBy: "t" }).then(() => { done = true })
      await new Promise((r) => setTimeout(r, 300))
      expect(done).toBe(false)
      await client.query("COMMIT")
      await outside
      expect((await pooled.listAccountLimitHistory("un", "credits")).map((e) => [e.seq, e.limit])).toEqual([[1, 8], [2, 9]])
    } finally {
      client.release()
    }
  })

  it("a unit refuses another account (A-UNIT clause 2)", async () => {
    const client = await pool.connect()
    try {
      await client.query("BEGIN")
      const inUnit = PostgresOverdraftStore.forUnit(client, "ua", { schema })
      await expect(inUnit.appendAccountLimit("ub", "credits", { limit: 1, setAt: 1, setBy: "t" })).rejects.toThrow(/another account/)
      await expect(inUnit.getAccountLimit("ub", "credits")).rejects.toThrow(/another account/)
      await expect(inUnit.listAccountLimitHistory("ub", "credits")).rejects.toThrow(/another account/)
      await client.query("ROLLBACK")
    } finally {
      client.release()
    }
  })

  it("privileges keep the history append only: without the REVOKE a PUBLIC default grant would let a role reach the trigger", async (ctx) => {
    const fresh = `${schema}_rv`
    const role = `${schema}_rv_app`
    await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`)
    await pool.query(`CREATE SCHEMA ${fresh}`)
    await pool.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${fresh} GRANT ALL ON TABLES TO PUBLIC`)
    await applyMigrations(pool, { schema: fresh })
    const code = async (client: { query(sql: string): Promise<unknown> }, sql: string) => {
      try { await client.query(sql) } catch (error) { return (error as { code?: string }).code }
      return undefined
    }
    let created = false
    const client = await pool.connect()
    let discard = false
    try {
      try {
        await pool.query(`DROP ROLE IF EXISTS ${role}`)
        await pool.query(`CREATE ROLE ${role}`)
        created = true
      } catch (error) {
        if ((error as { code?: string }).code !== "42501") throw error
        ctx.skip("CREATE ROLE refused: cannot play a second role here")
        return
      }
      // Explicit grants of the README recipe; this schema has PUBLIC default grants, so the
      // test below only proves the REVOKE. The recipe itself is proven in the next test.
      await pool.query(`GRANT USAGE ON SCHEMA ${fresh} TO ${role}`)
      await pool.query(`GRANT SELECT, INSERT, UPDATE ON ${fresh}.account_row TO ${role}`)
      await pool.query(`GRANT SELECT, INSERT ON ${fresh}.account_limit TO ${role}`)
      const owner = PostgresOverdraftStore.forPool(pool, { schema: fresh })
      await owner.appendAccountLimit("rv", "credits", { limit: 1, setAt: 1, setBy: "t" })
      // The owner reaches the trigger: integrity_constraint_violation.
      expect(await code(client, `UPDATE ${fresh}.account_limit SET amount = 5`)).toBe("23000")
      expect(await code(client, `DELETE FROM ${fresh}.account_limit`)).toBe("23000")
      expect(await code(client, `TRUNCATE ${fresh}.account_limit`)).toBe("23000")
      // A role with no explicit grant inherits SELECT/INSERT from PUBLIC but not the revoked three.
      try {
        try {
          await client.query(`SET ROLE ${role}`)
        } catch (error) {
          if ((error as { code?: string }).code !== "42501") throw error
          ctx.skip("SET ROLE refused (a CREATEROLE role that is not a superuser cannot become the new role)")
          return
        }
        // Minimal grants are enough to append, lock included, inside a unit.
        await client.query("BEGIN")
        const asRole = PostgresOverdraftStore.forUnit(client, "rv", { schema: fresh })
        await asRole.appendAccountLimit("rv", "credits", { limit: 2, setAt: 2, setBy: "app" })
        await client.query("COMMIT")
        expect(await asRole.getAccountLimit("rv", "credits")).toBe(2)
        expect(await code(client, `UPDATE ${fresh}.account_limit SET amount = 5`)).toBe("42501")
        expect(await code(client, `DELETE FROM ${fresh}.account_limit`)).toBe("42501")
        expect(await code(client, `TRUNCATE ${fresh}.account_limit`)).toBe("42501")
      } finally {
        await client.query("RESET ROLE").catch(() => { discard = true })
      }
    } finally {
      client.release(discard)
      if (created) {
        await pool.query(`DROP OWNED BY ${role}`).catch((e) => console.warn(`cleanup: DROP OWNED BY ${role} failed`, e))
        await pool.query(`DROP ROLE IF EXISTS ${role}`).catch((e) => console.warn(`cleanup: DROP ROLE ${role} failed`, e))
      }
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`)
    }
  })

  describe("least-privilege recipe, in a schema with no default grants to PUBLIC", () => {
    const fresh = `${schema}_lp`
    const role = `${schema}_lp_app`
    let usable = true
    const code = async (client: { query(sql: string): Promise<unknown> }, sql: string) => {
      try { await client.query(sql) } catch (error) { return (error as { code?: string }).code }
      return undefined
    }
    const asRole = async (body: (client: PoolClient) => Promise<void>) => {
      const client = await pool.connect()
      let discard = false
      try {
        await client.query(`SET ROLE ${role}`)
        try { await body(client) } finally { await client.query("RESET ROLE").catch(() => { discard = true }) }
      } finally {
        client.release(discard)
      }
    }

    beforeAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`)
      await pool.query(`DROP ROLE IF EXISTS ${role}`)
      try {
        await pool.query(`CREATE ROLE ${role}`)
      } catch (error) {
        if ((error as { code?: string }).code !== "42501") throw error
        usable = false
        return
      }
      await applyMigrations(pool, { schema: fresh })
      await pool.query(`GRANT USAGE ON SCHEMA ${fresh} TO ${role}`)
      await pool.query(`GRANT SELECT, INSERT, UPDATE ON ${fresh}.account_row TO ${role}`)
      await pool.query(`GRANT SELECT, INSERT ON ${fresh}.account_limit TO ${role}`)
      // A CREATEROLE user that is not a superuser can create the role but not become it.
      const probe = await pool.connect()
      try {
        await probe.query(`SET ROLE ${role}`)
        await probe.query("RESET ROLE")
      } catch (error) {
        if ((error as { code?: string }).code !== "42501") throw error
        usable = false
      } finally {
        probe.release()
      }
    })
    afterAll(async () => {
      await pool.query(`DROP OWNED BY ${role}`).catch((e) => console.warn(`cleanup: DROP OWNED BY ${role} failed`, e))
      await pool.query(`DROP ROLE IF EXISTS ${role}`).catch((e) => console.warn(`cleanup: DROP ROLE ${role} failed`, e))
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`)
    })

    it("USAGE + account_row SELECT/INSERT/UPDATE + account_limit SELECT/INSERT is enough to append, and nothing rewrites", async (ctx) => {
      if (!usable) return ctx.skip("CREATE ROLE or SET ROLE refused")
      await asRole(async (client) => {
        await client.query("BEGIN")
        const store = PostgresOverdraftStore.forUnit(client, "lp1", { schema: fresh })
        await store.appendAccountLimit("lp1", "credits", { limit: 3, setAt: 1, setBy: "app" })
        await client.query("COMMIT")
        expect(await store.getAccountLimit("lp1", "credits")).toBe(3)
        expect(await code(client, `UPDATE ${fresh}.account_limit SET amount = 5`)).toBe("42501")
        expect(await code(client, `DELETE FROM ${fresh}.account_limit`)).toBe("42501")
        expect(await code(client, `TRUNCATE ${fresh}.account_limit`)).toBe("42501")
      })
    })

    it("without UPDATE on account_row the append is refused: the README grant is required", async (ctx) => {
      if (!usable) return ctx.skip("CREATE ROLE or SET ROLE refused")
      await pool.query(`REVOKE UPDATE ON ${fresh}.account_row FROM ${role}`)
      try {
        await asRole(async (client) => {
          await client.query("BEGIN")
          const store = PostgresOverdraftStore.forUnit(client, "lp2", { schema: fresh })
          await expect(store.appendAccountLimit("lp2", "credits", { limit: 3, setAt: 1, setBy: "app" })).rejects.toMatchObject({ code: "42501" })
          await client.query("ROLLBACK")
        })
      } finally {
        await pool.query(`GRANT UPDATE ON ${fresh}.account_row TO ${role}`)
      }
    })
  })

  it("the table itself refuses unlimited with an amount, a negative amount and one above the safe range", async () => {
    await pool.query(`INSERT INTO ${schema}.account_row (account_id) VALUES ('ck') ON CONFLICT DO NOTHING`)
    const insert = (unlimited: boolean, amount: string | null, seq: number) => pool.query(
      `INSERT INTO ${schema}.account_limit (account_id, asset, seq, unlimited, amount, set_at, set_by) VALUES ('ck', 'CREDITS', $1, $2, $3, 1, 't')`,
      [seq, unlimited, amount],
    )
    await expect(insert(true, "5", 1)).rejects.toMatchObject({ code: "23514" })
    await expect(insert(false, "-1", 2)).rejects.toMatchObject({ code: "23514" })
    await expect(insert(false, "9007199254740992", 3)).rejects.toMatchObject({ code: "23514" })
    await insert(false, null, 4) // NULL with unlimited false removes the tier
    await insert(true, null, 5)
    await insert(false, "9007199254740991", 6)
  })

  it("migration 0004 fails and rolls back on a database that already holds a fiat line", async () => {
    const dev = `${schema}_dev`
    await pool.query(`DROP SCHEMA IF EXISTS ${dev} CASCADE`)
    try {
      expect(await applyMigrations(pool, { schema: dev, throughVersion: 3 })).toEqual([1, 2, 3])
      await pool.query(`INSERT INTO ${dev}.account_row (account_id) VALUES ('old')`)
      await pool.query(`INSERT INTO ${dev}.account_limit (account_id, asset, seq, unlimited, amount, set_at, set_by) VALUES ('old', 'USD', 1, false, 5, 1, 't')`)
      await expect(applyMigrations(pool, { schema: dev })).rejects.toThrow(/fiat asset: clean it first/)
      const { rows } = await pool.query(`SELECT max(version) AS v FROM ${dev}.schema_version`)
      expect(Number(rows[0].v)).toBe(3)
      // and the same through a table prefix
      await pool.query(`DROP SCHEMA ${dev} CASCADE`)
      await pool.query(`CREATE SCHEMA ${dev}`)
      expect(await applyMigrations(pool, { schema: dev, tablePrefix: "p_", throughVersion: 3 })).toEqual([1, 2, 3])
      await pool.query(`INSERT INTO ${dev}.p_account_row (account_id) VALUES ('old')`)
      await pool.query(`INSERT INTO ${dev}.p_account_limit (account_id, asset, seq, unlimited, amount, set_at, set_by) VALUES ('old', 'EUR', 1, false, 5, 1, 't')`)
      await expect(applyMigrations(pool, { schema: dev, tablePrefix: "p_" })).rejects.toThrow(/fiat asset: clean it first/)
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${dev} CASCADE`)
    }
  })

  it("the table itself refuses a fiat-form asset, behind the store", async () => {
    await pool.query(`INSERT INTO ${schema}.account_row (account_id) VALUES ('fk') ON CONFLICT DO NOTHING`)
    const insert = (asset: string, seq: number) => pool.query(
      `INSERT INTO ${schema}.account_limit (account_id, asset, seq, unlimited, amount, set_at, set_by) VALUES ('fk', $1, $2, false, 1, 1, 't')`,
      [asset, seq],
    )
    for (const [i, asset] of ["EUR", "USD", "XXX"].entries()) await expect(insert(asset, i + 1)).rejects.toMatchObject({ code: "23514" })
    await insert("APP_CREDITS", 10)
    await expect(insert("usd", 11)).rejects.toMatchObject({ code: "23514", constraint: "account_limit_asset_form" }) // not the stored form: the pattern CHECK refuses it
  })

  it("refuses to read back a stored limit above the safe integer range", async () => {
    await pool.query(`INSERT INTO ${schema}.account_row (account_id) VALUES ('big') ON CONFLICT DO NOTHING`)
    // The table's CHECK refuses such a row; drop it on a scratch schema to prove the reader's own guard.
    const scratch = `${schema}_big`
    await pool.query(`DROP SCHEMA IF EXISTS ${scratch} CASCADE`)
    await applyMigrations(pool, { schema: scratch })
    try {
      await pool.query(`ALTER TABLE ${scratch}.account_limit DROP CONSTRAINT account_limit_amount_range`)
      await pool.query(`INSERT INTO ${scratch}.account_row (account_id) VALUES ('big')`)
      await pool.query(`INSERT INTO ${scratch}.account_limit (account_id, asset, seq, unlimited, amount, set_at, set_by) VALUES ('big', 'CREDITS', 1, false, 9223372036854775807, 1, 't')`)
      const s = PostgresOverdraftStore.forPool(pool, { schema: scratch })
      await expect(s.getAccountLimit("big", "credits")).rejects.toThrow(RangeError)
      await expect(s.listAccountLimitHistory("big", "credits")).rejects.toThrow(RangeError)
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${scratch} CASCADE`)
    }
  })

  it("the table refuses a direct INSERT of a ref that is not in the stored form (app_credits, AIP://49/USD, usd), by the pattern CHECK", async () => {
    await pool.query(`INSERT INTO ${schema}.account_row (account_id) VALUES ('fm') ON CONFLICT DO NOTHING`)
    const insert = (asset: string, seq: number) => pool.query(
      `INSERT INTO ${schema}.account_limit (account_id, asset, seq, unlimited, amount, set_at, set_by) VALUES ('fm', $1, $2, false, 1, 1, 't')`,
      [asset, seq],
    )
    for (const [i, asset] of ["app_credits", "AIP://49/USD", "usd", "aip://49/APP_CREDITS", "ıP", "_X", "X", "XP\n"].entries()) {
      await expect(insert(asset, i + 1)).rejects.toMatchObject({ code: "23514", constraint: "account_limit_asset_form" })
    }
    // a well-formed fiat ref reaches the fiat CHECK, which comes after the pattern one
    await expect(insert("USD", 20)).rejects.toMatchObject({ code: "23514", constraint: "account_limit_asset_not_fiat" })
    await insert("APP_CREDITS", 21)
    await insert("3M", 22)
  })

  it("migration 0006 fails and rolls back on a database whose lines are not in the stored form", async () => {
    const dev = `${schema}_f6`
    await pool.query(`DROP SCHEMA IF EXISTS ${dev} CASCADE`)
    try {
      expect(await applyMigrations(pool, { schema: dev, throughVersion: 5 })).toEqual([1, 2, 3, 4, 5])
      await pool.query(`INSERT INTO ${dev}.account_row (account_id) VALUES ('old')`)
      await pool.query(`INSERT INTO ${dev}.account_limit (account_id, asset, seq, unlimited, amount, set_at, set_by) VALUES ('old', 'app_credits', 1, false, 5, 1, 't')`)
      await expect(applyMigrations(pool, { schema: dev })).rejects.toThrow(/not a normalised ref: clean it first/)
      const { rows } = await pool.query(`SELECT max(version) AS v FROM ${dev}.schema_version`)
      expect(Number(rows[0].v)).toBe(5)
      // clean it by hand as the message says, then it applies
      await pool.query(`ALTER TABLE ${dev}.account_limit DISABLE TRIGGER account_limit_no_rewrite`)
      await pool.query(`UPDATE ${dev}.account_limit SET asset = upper(asset)`)
      await pool.query(`ALTER TABLE ${dev}.account_limit ENABLE TRIGGER account_limit_no_rewrite`)
      expect(await applyMigrations(pool, { schema: dev })).toEqual([6, 7])
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${dev} CASCADE`)
    }
  })

  it("the whole chain 0000 to 0007 applies in table prefix mode and the pattern CHECK is there", async () => {
    const pre = `${schema}_p6`
    await pool.query(`DROP SCHEMA IF EXISTS ${pre} CASCADE`)
    await pool.query(`CREATE SCHEMA ${pre}`)
    try {
      expect(await applyMigrations(pool, { schema: pre, tablePrefix: "p_" })).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
      const { rows } = await pool.query(`SELECT conname FROM pg_constraint WHERE conrelid = '${pre}.p_account_limit'::regclass AND contype = 'c' ORDER BY conname`)
      expect(rows.map(r => r.conname)).toContain("account_limit_asset_form")
      await pool.query(`INSERT INTO ${pre}.p_account_row (account_id) VALUES ('x')`)
      await expect(pool.query(`INSERT INTO ${pre}.p_account_limit (account_id, asset, seq, unlimited, amount, set_at, set_by) VALUES ('x', 'app_credits', 1, false, 1, 1, 't')`)).rejects.toMatchObject({ code: "23514", constraint: "account_limit_asset_form" })
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${pre} CASCADE`)
    }
  })

  // A guard of the migration RUNNER (not of 0006 in particular): whatever the connection's default isolation, two
  // migrators racing on one schema apply each version once and a replay applies nothing.
  it("runner guard: applyMigrations under default_transaction_isolation=serializable, two concurrent migrators apply each version once, then it replays empty", async () => {
    const strictA = new Pool({ connectionString: URL, max: 2, options: "-c default_transaction_isolation=serializable" })
    const strictB = new Pool({ connectionString: URL, max: 2, options: "-c default_transaction_isolation=serializable" })
    const conc = `${schema}_conc`
    await pool.query(`DROP SCHEMA IF EXISTS ${conc} CASCADE`)
    try {
      const [ra, rb] = await Promise.all([applyMigrations(strictA, { schema: conc }), applyMigrations(strictB, { schema: conc })])
      expect([...ra, ...rb].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
      expect(await applyMigrations(strictA, { schema: conc })).toEqual([])
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${conc} CASCADE`)
      await Promise.all([strictA.end(), strictB.end()])
    }
  })

  it("migrations replay without effect and 2 -> 3 -> 4 -> 5 -> 7 -> 8 apply in steps", async () => {
    expect(await applyMigrations(pool, { schema })).toEqual([])
    const other = `${schema}_n`
    await pool.query(`DROP SCHEMA IF EXISTS ${other} CASCADE`)
    try {
      expect(await applyMigrations(pool, { schema: other, throughVersion: 2 })).toEqual([1, 2])
      expect(await applyMigrations(pool, { schema: other, throughVersion: 3 })).toEqual([3])
      expect(await applyMigrations(pool, { schema: other, throughVersion: 5 })).toEqual([4, 5])
      expect(await applyMigrations(pool, { schema: other })).toEqual([6, 7, 8])
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${other} CASCADE`)
    }
  })
})
