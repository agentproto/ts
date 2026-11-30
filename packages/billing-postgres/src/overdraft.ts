import { assertAccountLimit, type AccountLimit, type AccountLimitEntry, type AppendAccountLimit, type BillingOverdraftStore } from "@agentproto/billing"
import type { Pool } from "pg"
import type { Queryable } from "./queryable.js"
import { namespace, type PostgresNamespace } from "./migrations.js"

function isPool(db: Queryable): db is Pool {
  return typeof (db as Partial<Pool>).connect === "function"
}

export class PostgresOverdraftStore implements BillingOverdraftStore {
  private readonly names: ReturnType<typeof namespace>

  /** `db` is the connection of the running unit when called inside one, else a pool. */
  constructor(private readonly db: Queryable, options: PostgresNamespace = {}) {
    this.names = namespace(options)
  }

  async getAccountLimit(accountId: string, asset: string): Promise<AccountLimit | undefined> {
    const { rows } = await this.db.query<{ unlimited: boolean; amount: string | null }>(
      `SELECT unlimited, amount FROM ${this.names.table("account_limit")}
       WHERE account_id = $1 AND asset = $2 ORDER BY seq DESC LIMIT 1`,
      [accountId, asset],
    )
    const row = rows[0]
    if (!row) return undefined
    return row.unlimited ? null : Number(row.amount)
  }

  async appendAccountLimit(accountId: string, asset: string, entry: AppendAccountLimit): Promise<AccountLimitEntry> {
    assertAccountLimit(entry.limit)
    // Given a pool, the lock and the insert must share one connection and one transaction.
    // Given a unit's client, join the unit: its transaction holds the lock until it ends.
    if (!isPool(this.db)) return this.append(this.db, accountId, asset, entry)
    const client = await this.db.connect()
    let discard = false
    try {
      await client.query("BEGIN")
      const row = await this.append(client, accountId, asset, entry)
      await client.query("COMMIT")
      return row
    } catch (error) {
      await client.query("ROLLBACK").catch(() => { discard = true })
      throw error
    } finally {
      client.release(discard)
    }
  }

  private async append(db: Queryable, accountId: string, asset: string, entry: AppendAccountLimit): Promise<AccountLimitEntry> {
    const accounts = this.names.table("account_row")
    // Same lock as withAccount: the account row, held until the transaction ends.
    await db.query(`INSERT INTO ${accounts} (account_id) VALUES ($1) ON CONFLICT DO NOTHING`, [accountId])
    await db.query(`SELECT account_id FROM ${accounts} WHERE account_id = $1 FOR UPDATE`, [accountId])
    const { rows } = await db.query<{ seq: string }>(
      `INSERT INTO ${this.names.table("account_limit")}
         (account_id, asset, seq, unlimited, amount, set_at, set_by, reason)
       SELECT $1, $2, COALESCE(MAX(seq), 0) + 1, $3, $4, $5, $6, $7
       FROM ${this.names.table("account_limit")} WHERE account_id = $1 AND asset = $2
       RETURNING seq`,
      [accountId, asset, entry.limit === null, entry.limit, entry.setAt, entry.setBy ?? null, entry.reason ?? null],
    )
    return { accountId, asset, seq: Number(rows[0]!.seq), ...entry }
  }

  async listAccountLimitHistory(accountId: string, asset: string): Promise<AccountLimitEntry[]> {
    const { rows } = await this.db.query<{
      seq: string; unlimited: boolean; amount: string | null; set_at: string; set_by: string | null; reason: string | null
    }>(
      `SELECT seq, unlimited, amount, set_at, set_by, reason FROM ${this.names.table("account_limit")}
       WHERE account_id = $1 AND asset = $2 ORDER BY seq`,
      [accountId, asset],
    )
    return rows.map((r) => ({
      accountId, asset, seq: Number(r.seq), limit: r.unlimited ? null : Number(r.amount), setAt: Number(r.set_at),
      ...(r.set_by !== null ? { setBy: r.set_by } : {}),
      ...(r.reason !== null ? { reason: r.reason } : {}),
    }))
  }
}
