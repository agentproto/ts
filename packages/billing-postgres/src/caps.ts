import { capDecimal, capRequestHash, type BillingCapStore, type CapAdmission, type CapAdmitResult, type CapEntry, type CapQuery, type CapRecordedEntry } from "@agentproto/billing/spend"
import type { Pool } from "pg"
import { namespace, type PostgresNamespace } from "./migrations.js"
import type { Queryable } from "./queryable.js"

interface Row { action_key: string; request_hash: string; acting_account_id: string; category_id: string; at: string; credits: string; provider_cost: string }

/** The timestamp of an epoch-millisecond parameter, exact (no float): the admission clock, never now(). */
const at = (n: number) => `('epoch'::timestamptz + $${n}::bigint * interval '1 millisecond')`
const SELECT = (table: string) => `SELECT action_key, request_hash, acting_account_id, category_id,
  floor(extract(epoch from admitted_at) * 1000)::text AS at, credits::text, provider_cost::text FROM ${table}`

const entryOf = (r: Row): CapRecordedEntry => ({
  key: r.action_key, requestHash: r.request_hash, accountId: r.acting_account_id, categoryId: r.category_id,
  at: Number(r.at), credits: Number(r.credits), providerCost: Number(r.provider_cost),
})

/**
 * The cap counters on Postgres (`cap_usage`, `cap_guard`). `admit` is one transaction: it locks the guard
 * row of every shared scope in a fixed order (an account's, the platform's), reads the totals, checks the
 * thresholds and inserts the row before the locks are released, so two admissions on a shared scope
 * serialize across connections and processes. Time is the admission clock given by the caller, never now().
 */
export class PostgresCapStore implements BillingCapStore {
  private readonly names: ReturnType<typeof namespace>
  constructor(private readonly pool: Pool, options: PostgresNamespace = {}) {
    this.names = namespace(options)
  }

  private get usage() { return this.names.table("cap_usage") }
  private get guard() { return this.names.table("cap_guard") }

  async add(entry: CapEntry): Promise<void> {
    await this.insert(this.pool, { ...entry, requestHash: await capRequestHash(entry) })
  }

  async has(key: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(`SELECT 1 FROM ${this.usage} WHERE action_key = $1`, [key])
    return (rowCount ?? 0) > 0
  }

  async get(key: string): Promise<CapRecordedEntry | null> {
    const { rows } = await this.pool.query<Row>(`${SELECT(this.usage)} WHERE action_key = $1`, [key])
    return rows[0] ? entryOf(rows[0]) : null
  }

  async sum(q: CapQuery): Promise<number> {
    const col = q.measure === "credits" ? "credits" : "provider_cost"
    const { rows } = await this.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(${col}), 0)::text AS total FROM ${this.usage}
       WHERE admitted_at >= ${at(1)} AND ($2::text IS NULL OR acting_account_id = $2)
         AND ($3::text[] IS NULL OR category_id = ANY($3)) AND ($4::text IS NULL OR action_key <> $4)`,
      [q.since, q.accountId ?? null, q.categories ? [...q.categories] : null, q.excludeKey ?? null],
    )
    return Number(rows[0]!.total)
  }

  private async insert(db: Queryable, e: CapRecordedEntry): Promise<boolean> {
    const { rowCount } = await db.query(
      `INSERT INTO ${this.usage} (action_key, request_hash, acting_account_id, category_id, admitted_at, credits, provider_cost)
       VALUES ($1, $2, $3, $4, ${at(5)}, $6::numeric, $7::numeric) ON CONFLICT (action_key) DO NOTHING`,
      [e.key, e.requestHash, e.accountId, e.categoryId, e.at, capDecimal(e.credits), capDecimal(e.providerCost)],
    )
    return (rowCount ?? 0) > 0
  }

  async admit(a: CapAdmission): Promise<CapAdmitResult> {
    const candidate: CapRecordedEntry = { key: a.key, accountId: a.accountId, categoryId: a.categoryId, at: a.at, credits: a.credits, providerCost: a.providerCost, requestHash: a.requestHash }
    const creditsText = capDecimal(a.credits)
    const costText = capDecimal(a.providerCost)
    const scopes = [...new Set(a.caps.map(c => (c.scope === "platform" ? "platform" : `account:${a.accountId}`)))].sort()
    // The guard rows exist before the transaction (a short statement of their own), so locking never waits on an insert.
    for (const scope of scopes) await this.pool.query(`INSERT INTO ${this.guard} (scope) VALUES ($1) ON CONFLICT DO NOTHING`, [scope])
    const client = await this.pool.connect()
    let discard = false
    try {
      await client.query("BEGIN")
      for (const scope of scopes) await client.query(`SELECT scope FROM ${this.guard} WHERE scope = $1 FOR UPDATE`, [scope])
      const decided = (row: Row): CapAdmitResult => row.request_hash === a.requestHash
        ? { status: "admitted", replayed: true, entry: entryOf(row) }
        : { status: "conflict", storedHash: row.request_hash }
      const found = await client.query<Row>(`${SELECT(this.usage)} WHERE action_key = $1`, [a.key])
      if (found.rows[0]) {
        await client.query("COMMIT")
        return decided(found.rows[0])
      }
      for (const cap of a.caps) {
        const col = cap.measure === "credits" ? "credits" : "provider_cost"
        const mine = cap.measure === "credits" ? creditsText : costText
        const { rows } = await client.query<{ total: string; over: boolean }>(
          `SELECT (COALESCE(SUM(${col}), 0) + $4::numeric)::text AS total, COALESCE(SUM(${col}), 0) + $4::numeric > $5::numeric AS over
           FROM ${this.usage}
           WHERE admitted_at >= ${at(1)} AND ($2::text IS NULL OR acting_account_id = $2) AND ($3::text[] IS NULL OR category_id = ANY($3))`,
          [cap.since, cap.scope === "account" ? a.accountId : null, cap.categories ? [...cap.categories] : null, mine, capDecimal(cap.limit)],
        )
        if (rows[0]!.over) {
          await client.query("ROLLBACK")
          return { status: "refused", capId: cap.id, value: Number(rows[0]!.total), limit: cap.limit }
        }
      }
      if (!(await this.insert(client, candidate))) {
        // The same key landed meanwhile with no shared scope to serialize on: one decision, counted once.
        const again = await client.query<Row>(`${SELECT(this.usage)} WHERE action_key = $1`, [a.key])
        await client.query("COMMIT")
        return decided(again.rows[0]!)
      }
      await client.query("COMMIT")
      return { status: "admitted", replayed: false, entry: candidate }
    } catch (error) {
      await client.query("ROLLBACK").catch(() => { discard = true })
      throw error
    } finally {
      client.release(discard)
    }
  }
}
