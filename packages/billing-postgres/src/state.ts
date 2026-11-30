import type { Pool } from "pg"
import type { AccessRecord, BillingStateStore, DeferredFact, PeriodRecord } from "@agentproto/billing"
import type { Queryable } from "./queryable.js"
import { namespace, type PostgresNamespace } from "./migrations.js"
import type { PostgresStoragePort } from "./storage.js"

export interface PostgresStateOptions extends PostgresNamespace {
  /**
   * The storage this state is written beside. A write made while one of its `withAccount` units runs in the same
   * async chain joins the unit's transaction: periods, the payment link and deferred facts land with the journal or not at all.
   */
  storage?: PostgresStoragePort
}

/** The `BillingStateStore` on Postgres (migration 0002): periods, access, the payment link and deferred facts. */
export class PostgresBillingStateStore implements BillingStateStore {
  private readonly names: ReturnType<typeof namespace>

  private constructor(private readonly pool: Pool, private readonly storage: PostgresStoragePort | undefined, options: PostgresNamespace) {
    this.names = namespace(options)
  }

  static forPool(pool: Pool, options: PostgresStateOptions = {}): PostgresBillingStateStore {
    const { storage, ...ns } = options
    return new PostgresBillingStateStore(pool, storage, ns)
  }

  private get db(): Queryable {
    return this.storage?.currentUnit()?.client ?? this.pool
  }

  async putPeriod(p: PeriodRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.names.table("period")} (id, account_id, offer_id, payload) VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (id) DO UPDATE SET account_id = EXCLUDED.account_id, offer_id = EXCLUDED.offer_id, payload = EXCLUDED.payload`,
      [p.id, p.accountId, p.offerId, JSON.stringify(p)])
  }

  async getPeriod(id: string): Promise<PeriodRecord | null> {
    const { rows } = await this.db.query<{ payload: PeriodRecord }>(`SELECT payload FROM ${this.names.table("period")} WHERE id = $1`, [id])
    return rows[0]?.payload ?? null
  }

  async listPeriods(filter?: { accountId?: string; offerId?: string }): Promise<PeriodRecord[]> {
    // an empty string filters nothing, like the in-memory store
    const { rows } = await this.db.query<{ payload: PeriodRecord }>(
      `SELECT payload FROM ${this.names.table("period")}
       WHERE ($1::text IS NULL OR account_id = $1) AND ($2::text IS NULL OR offer_id = $2) ORDER BY id`,
      [filter?.accountId || null, filter?.offerId || null])
    return rows.map(r => r.payload)
  }

  /**
   * The link from a payment movement to the account it landed on. Written once: the same account again is a
   * replay and changes nothing; another account is refused, because a refund or a dispute names only the
   * movement and would silently follow the new link to the wrong journal.
   */
  async putPayment(movement: string, accountId: string): Promise<void> {
    const { rows } = await this.db.query<{ account_id: string }>(
      `INSERT INTO ${this.names.table("payment")} (movement, account_id) VALUES ($1, $2)
       ON CONFLICT (movement) DO UPDATE SET account_id = ${this.names.table("payment")}.account_id
       RETURNING account_id`, [movement, accountId])
    if (rows[0]!.account_id !== accountId) {
      throw new Error(`payment ${movement} is already linked to account ${rows[0]!.account_id}, not ${accountId}`)
    }
  }

  async paymentAccount(movement: string): Promise<string | null> {
    const { rows } = await this.db.query<{ account_id: string }>(`SELECT account_id FROM ${this.names.table("payment")} WHERE movement = $1`, [movement])
    return rows[0]?.account_id ?? null
  }

  async putAccess(a: AccessRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.names.table("access_grant")} (id, account_id, payload) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (id) DO UPDATE SET account_id = EXCLUDED.account_id, payload = EXCLUDED.payload`,
      [a.id, a.accountId, JSON.stringify(a)])
  }

  async getAccess(id: string): Promise<AccessRecord | null> {
    const { rows } = await this.db.query<{ payload: AccessRecord }>(`SELECT payload FROM ${this.names.table("access_grant")} WHERE id = $1`, [id])
    return rows[0]?.payload ?? null
  }

  async listAccess(accountId: string): Promise<AccessRecord[]> {
    const { rows } = await this.db.query<{ payload: AccessRecord }>(
      `SELECT payload FROM ${this.names.table("access_grant")} WHERE account_id = $1 ORDER BY id`, [accountId])
    return rows.map(r => r.payload)
  }

  /** Idempotent by the fact's identity (payment, type, movement and, for a dispute, status): the same fact twice is kept once. */
  async deferFact(paymentMovement: string, fact: DeferredFact): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.names.table("deferred_fact")} (payment_movement, fact_type, movement, status, payload) VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (payment_movement, fact_type, movement, status) DO UPDATE SET payload = EXCLUDED.payload`,
      [paymentMovement, fact.type, fact.movement, fact.type === "dispute" ? fact.status : "", JSON.stringify(fact)])
  }

  /** One statement removes and returns the facts: two takers never both get the same fact. */
  async takeDeferred(paymentMovement: string): Promise<DeferredFact[]> {
    const { rows } = await this.db.query<{ payload: DeferredFact }>(
      `DELETE FROM ${this.names.table("deferred_fact")} WHERE payment_movement = $1 RETURNING payload`, [paymentMovement])
    return rows.map(r => r.payload)
  }
}
