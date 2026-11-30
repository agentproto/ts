import { assertAppendAccountLimit, isFiatFormAsset, limitWriteAsset, normalizeLimitAsset, type AccountLimit, type AccountLimitEntry, type AppendAccountLimit, type BillingOverdraftStore } from "@agentproto/billing"
import type { Pool } from "pg"
import type { Queryable } from "./queryable.js"
import { namespace, type PostgresNamespace } from "./migrations.js"

/** A stored limit above the safe integer range cannot be read back exactly: refuse rather than round. */
function safeAmount(amount: string): number {
  const n = Number(amount)
  if (!Number.isSafeInteger(n)) throw new RangeError(`Stored account limit is not a safe integer: ${String(amount)}`)
  return n
}

/** Explicit mapping of the columns: the word, an amount, or (NULL with unlimited false) a removed tier. */
function readLimit(unlimited: boolean, amount: string | null): AccountLimit | undefined {
  if (unlimited) return "unlimited"
  return amount === null ? undefined : safeAmount(amount)
}

type Target = { pool: Pool } | { unit: Queryable; accountId: string }

export class PostgresOverdraftStore implements BillingOverdraftStore {
  private readonly names: ReturnType<typeof namespace>

  private constructor(private readonly target: Target, options: PostgresNamespace) {
    this.names = namespace(options)
  }

  /** Each change runs in its own transaction on its own connection, under the account row lock. */
  static forPool(pool: Pool, options: PostgresNamespace = {}): PostgresOverdraftStore {
    return new PostgresOverdraftStore({ pool }, options)
  }

  /**
   * Joins the transaction of a running `withAccount` unit: `client` is the unit's connection, already
   * past BEGIN, and `accountId` is the unit's account. The unit's transaction must run in READ COMMITTED,
   * as `withAccount` of the Postgres storage does: under repeatable read or serializable its snapshot
   * would predate the account row lock and a read of the limit could be stale.
   * Outside a transaction every statement commits alone and the lock is released at once, so joining
   * means nothing there.
   * A change for another account is refused (A-UNIT clause 2); the transaction, and its lock, end with the unit.
   */
  static forUnit(client: Queryable, accountId: string, options: PostgresNamespace = {}): PostgresOverdraftStore {
    return new PostgresOverdraftStore({ unit: client, accountId }, options)
  }

  private get reader(): Queryable {
    return "pool" in this.target ? this.target.pool : this.target.unit
  }

  private checkUnit(accountId: string): void {
    if ("unit" in this.target && this.target.accountId !== accountId) {
      throw new Error(`a unit is open for ${this.target.accountId}: another account (${accountId}) cannot be used inside it`)
    }
  }

  async getAccountLimit(accountId: string, rawAsset: string): Promise<AccountLimit | undefined> {
    const asset = normalizeLimitAsset(rawAsset)
    this.checkUnit(accountId)
    if (isFiatFormAsset(asset)) return undefined // the table holds no line on a fiat asset
    const { rows } = await this.reader.query<{ unlimited: boolean; amount: string | null }>(
      `SELECT unlimited, amount FROM ${this.names.table("account_limit")}
       WHERE account_id = $1 AND asset = $2 ORDER BY seq DESC LIMIT 1`,
      [accountId, asset],
    )
    const row = rows[0]
    if (!row) return undefined
    return readLimit(row.unlimited, row.amount)
  }

  async appendAccountLimit(accountId: string, rawAsset: string, entry: AppendAccountLimit): Promise<AccountLimitEntry> {
    assertAppendAccountLimit(entry)
    const asset = limitWriteAsset(rawAsset)
    this.checkUnit(accountId)
    if ("unit" in this.target) return this.append(this.target.unit, accountId, asset, entry)
    const client = await this.target.pool.connect()
    let discard = false
    try {
      // READ COMMITTED: a default_transaction_isolation of repeatable read or serializable would take the snapshot before the lock
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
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
      [accountId, asset, entry.remove === true ? false : entry.limit === "unlimited", entry.remove === true || entry.limit === "unlimited" ? null : entry.limit, entry.setAt, entry.setBy, entry.reason ?? null],
    )
    return {
      accountId, asset, seq: Number(rows[0]!.seq), setAt: entry.setAt, setBy: entry.setBy,
      ...(entry.remove === true ? {} : { limit: entry.limit }),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    }
  }

  async listAccountLimitHistory(accountId: string, rawAsset: string): Promise<AccountLimitEntry[]> {
    const asset = normalizeLimitAsset(rawAsset)
    this.checkUnit(accountId)
    if (isFiatFormAsset(asset)) return []
    const { rows } = await this.reader.query<{
      seq: string; unlimited: boolean; amount: string | null; set_at: string; set_by: string; reason: string | null
    }>(
      `SELECT seq, unlimited, amount, set_at, set_by, reason FROM ${this.names.table("account_limit")}
       WHERE account_id = $1 AND asset = $2 ORDER BY seq`,
      [accountId, asset],
    )
    return rows.map((r) => {
      const limit = readLimit(r.unlimited, r.amount)
      return {
        accountId, asset, seq: Number(r.seq), setAt: Number(r.set_at), setBy: r.set_by,
        ...(limit !== undefined ? { limit } : {}),
        ...(r.reason !== null ? { reason: r.reason } : {}),
      }
    })
  }
}
