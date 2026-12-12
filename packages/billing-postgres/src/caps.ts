import { assertAdmissionHash, capDecimal, capRequestHash, type CapAdmission, type CapAdmitResult, type CapEntry, type CapEntryState, type CapQuery, type CapRecordedEntry, type CapReleaseResult, type CapSettleResult, type CapSettlement, type SettleableCapStore } from "@agentproto/billing/spend"
import type { Pool, PoolClient } from "pg"
import { namespace, type PostgresNamespace } from "./migrations.js"
import type { Queryable } from "./queryable.js"

interface Row { action_key: string; request_hash: string; acting_account_id: string; category_id: string; at: string; credits: string; provider_cost: string; state: CapEntryState }

/** The timestamp of an epoch-millisecond parameter, exact (no float): the admission clock, never now(). */
const at = (n: number) => `('epoch'::timestamptz + $${n}::bigint * interval '1 millisecond')`
const SELECT = (table: string) => `SELECT action_key, request_hash, acting_account_id, category_id,
  floor(extract(epoch from admitted_at)::numeric * 1000)::text AS at, credits::text, provider_cost::text, state FROM ${table}`

const entryOf = (r: Row): CapRecordedEntry => ({
  key: r.action_key, requestHash: r.request_hash, accountId: r.acting_account_id, categoryId: r.category_id,
  at: Number(r.at), credits: Number(r.credits), providerCost: Number(r.provider_cost),
  ...(r.state === "settled" ? {} : { state: r.state }),
})

/**
 * The cap counters on Postgres (`cap_usage`, `cap_guard`). `admit` is one transaction: it locks the guard
 * row of every shared scope in a fixed order (an account's, the platform's), reads the totals, checks the
 * thresholds and inserts the row before the locks are released, so two admissions on a shared scope
 * serialize across connections and processes. Time is the admission clock given by the caller, never now().
 */
export class PostgresCapStore implements SettleableCapStore {
  private readonly names: ReturnType<typeof namespace>
  constructor(private readonly pool: Pool, options: PostgresNamespace = {}) {
    this.names = namespace(options)
  }

  private get usage() { return this.names.table("cap_usage") }
  private get guard() { return this.names.table("cap_guard") }

  /**
   * Record an action (the `CapMeter` write). It adds to the totals an admission reads under its locks, so it
   * takes part (CAP4: every writer that affects those totals): it locks the guard rows of the acting account
   * and of the platform, in the same fixed order as `admit`, then inserts. It does not check any cap: what
   * `add` records has already happened, so there is nothing to refuse (a refusing admission is `admit`).
   */
  async add(entry: CapEntry): Promise<void> {
    const row = { ...entry, requestHash: await capRequestHash(entry) }
    await this.inTransaction([`account:${entry.accountId}`, "platform"], client => this.insert(client, row).then(() => undefined))
  }

  /** Create the guard rows, then lock them in a fixed order inside a READ COMMITTED transaction and run `body` there. */
  private async inTransaction<T>(scopes: readonly string[], body: (client: PoolClient) => Promise<T>): Promise<T> {
    const ordered = [...new Set(scopes)].sort()
    const client = await this.pool.connect()
    let discard = false
    try {
      // The guard rows are created in a transaction of their own (READ COMMITTED: ON CONFLICT DO NOTHING under
      // repeatable read or serializable fails on a row inserted after the snapshot), so locking never waits on an insert.
      if (ordered.length > 0) {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
        await client.query(`INSERT INTO ${this.guard} (scope) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, [ordered])
        await client.query("COMMIT")
      }
      // READ COMMITTED: under repeatable read or serializable the snapshot would predate the locks and the sums would be stale
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
      for (const scope of ordered) await client.query(`SELECT scope FROM ${this.guard} WHERE scope = $1 FOR UPDATE`, [scope])
      const result = await body(client)
      await client.query("COMMIT")
      return result
    } catch (error) {
      await client.query("ROLLBACK").catch(() => { discard = true })
      throw error
    } finally {
      client.release(discard)
    }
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
      `INSERT INTO ${this.usage} (action_key, request_hash, acting_account_id, category_id, admitted_at, credits, provider_cost, state)
       VALUES ($1, $2, $3, $4, ${at(5)}, $6::numeric, $7::numeric, $8) ON CONFLICT (action_key) DO NOTHING`,
      [e.key, e.requestHash, e.accountId, e.categoryId, e.at, capDecimal(e.credits), capDecimal(e.providerCost), e.state ?? "settled"],
    )
    return (rowCount ?? 0) > 0
  }

  async admit(a: CapAdmission): Promise<CapAdmitResult> {
    await assertAdmissionHash(a)
    const candidate: CapRecordedEntry = { key: a.key, accountId: a.accountId, categoryId: a.categoryId, at: a.at, credits: a.credits, providerCost: a.providerCost, requestHash: a.requestHash, ...(a.reserve ? { state: "reserved" as const } : {}) }
    const creditsText = capDecimal(a.credits)
    const costText = capDecimal(a.providerCost)
    const scopes = a.caps.map(c => (c.scope === "platform" ? "platform" : `account:${a.accountId}`))
    return this.inTransaction(scopes, async (client): Promise<CapAdmitResult> => {
      const decided = (row: Row): CapAdmitResult => row.request_hash === a.requestHash
        ? { status: "admitted", replayed: true, entry: entryOf(row) }
        : { status: "conflict", storedHash: row.request_hash }
      const found = await client.query<Row>(`${SELECT(this.usage)} WHERE action_key = $1`, [a.key])
      if (found.rows[0]) return decided(found.rows[0])
      for (const cap of a.caps) {
        const col = cap.measure === "credits" ? "credits" : "provider_cost"
        const mine = cap.measure === "credits" ? creditsText : costText
        const { rows } = await client.query<{ total: string; over: boolean }>(
          `SELECT (COALESCE(SUM(${col}), 0) + $4::numeric)::text AS total, COALESCE(SUM(${col}), 0) + $4::numeric > $5::numeric AS over
           FROM ${this.usage}
           WHERE admitted_at >= ${at(1)} AND ($2::text IS NULL OR acting_account_id = $2) AND ($3::text[] IS NULL OR category_id = ANY($3))
             AND action_key <> $6`,
          [cap.since, cap.scope === "account" ? a.accountId : null, cap.categories ? [...cap.categories] : null, mine, capDecimal(cap.limit), a.key],
        )
        if (rows[0]!.over) return { status: "refused", capId: cap.id, value: Number(rows[0]!.total), limit: cap.limit }
      }
      if (!(await this.insert(client, candidate))) {
        // The same key landed meanwhile with no shared scope to serialize on: one decision, counted once.
        const again = await client.query<Row>(`${SELECT(this.usage)} WHERE action_key = $1`, [a.key])
        return decided(again.rows[0]!)
      }
      return { status: "admitted", replayed: false, entry: candidate }
    })
  }
  /**
   * Replace a reservation's estimate with the real cost. Locks the guard rows of the row's account and of the
   * platform (the same fixed order as `admit`), so the correction serializes with every admission reading the
   * totals. Never refused. A row admitted outright, or settled at other amounts, or released, is a conflict.
   */
  async settle(s: CapSettlement): Promise<CapSettleResult> {
    const creditsText = capDecimal(s.credits)
    const costText = capDecimal(s.providerCost)
    const head = await this.get(s.key)
    if (!head) return { status: "not_found" }
    return this.inTransaction([`account:${head.accountId}`, "platform"], async (client): Promise<CapSettleResult> => {
      const found = await client.query<Row>(`${SELECT(this.usage)} WHERE action_key = $1 FOR UPDATE`, [s.key])
      const row = found.rows[0]
      if (!row) return { status: "not_found" }
      const previous = { credits: Number(row.credits), providerCost: Number(row.provider_cost) }
      if (row.state === "reserved") {
        await client.query(`UPDATE ${this.usage} SET credits = $2::numeric, provider_cost = $3::numeric, state = 'settled' WHERE action_key = $1`, [s.key, creditsText, costText])
        const after = await client.query<Row>(`${SELECT(this.usage)} WHERE action_key = $1`, [s.key])
        return { status: "settled", replayed: false, previous, entry: entryOf(after.rows[0]!) }
      }
      if (row.state === "settled" && Number(row.credits) === s.credits && Number(row.provider_cost) === s.providerCost) {
        return { status: "settled", replayed: true, previous, entry: entryOf(row) }
      }
      return { status: "conflict", state: row.state }
    })
  }

  /** Drop a reservation to 0 (the call never happened), under the same locks as `settle`. */
  async release(key: string): Promise<CapReleaseResult> {
    const head = await this.get(key)
    if (!head) return { status: "not_found" }
    return this.inTransaction([`account:${head.accountId}`, "platform"], async (client): Promise<CapReleaseResult> => {
      const found = await client.query<Row>(`${SELECT(this.usage)} WHERE action_key = $1 FOR UPDATE`, [key])
      const row = found.rows[0]
      if (!row) return { status: "not_found" }
      const previous = { credits: Number(row.credits), providerCost: Number(row.provider_cost) }
      if (row.state === "reserved") {
        await client.query(`UPDATE ${this.usage} SET credits = 0, provider_cost = 0, state = 'released' WHERE action_key = $1`, [key])
        return { status: "released", replayed: false, previous }
      }
      if (row.state === "released") return { status: "released", replayed: true, previous }
      return { status: "conflict", state: row.state }
    })
  }
}
