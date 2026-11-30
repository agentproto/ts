/**
 * A Postgres backing for the storage contract cases: the shape of annex C of
 * AIP-74, as a real relational engine, played at TWO connections over one
 * database (two `pg` clients, the way two processes share one store).
 *
 * The database is the guard, not the adapter: the `lot` table carries the
 * three CHECK constraints of the annex (`remaining <= original`,
 * `remaining >= floor`, `reserved <= remaining - floor`, each vacuous when
 * `floor` IS NULL, which is exactly the guard letting go of an unbounded
 * lot), the journal's `UNIQUE (account_id, id)` is "a key writes once", the
 * lot's PRIMARY KEY is "a lot is created once", and the whole commit is one
 * transaction, so a refusal writes nothing anywhere. `withAccount` holds the
 * account row (`SELECT ... FOR UPDATE`) for the whole unit: reads and writes
 * through the port join the transaction, a throw rolls everything back, and
 * a reader on another connection sees the committed journal only.
 *
 * The schema lives behind a flag so the suite can also be played WITHOUT the
 * lot CHECKs: the red half of the proof - a store missing the constraints
 * accepts what it must refuse, and the cases fail on it.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { Client, types as pgTypes } from "pg"
import type { ClockPort, StoragePort } from "@agentproto/wallet/ports"
import type { Lot, LotStatus, WalletEvent } from "@agentproto/wallet"
import { floorOf } from "@agentproto/wallet"
import type { CapEntry, CapMeter, CapQuery } from "../spend/index.js"

// bigint comes back as a string from pg: the journal's numbers are integers,
// and the cases compare them as numbers.
pgTypes.setTypeParser(20, (v: string) => Number.parseInt(v, 10))

const id = (schema: string, table: string): string => `"${schema}"."${table}"`

export interface PgSchemaOptions {
  /** False creates the lot table WITHOUT its CHECK constraints: the store that violates clauses 4 and 8. */
  constraints: boolean
}

export async function createPgSchema(client: Client, schema: string, opts: PgSchemaOptions): Promise<void> {
  await client.query(`CREATE SCHEMA "${schema}"`)
  await client.query(`CREATE TABLE ${id(schema, "account_row")} (account_id text PRIMARY KEY)`)
  await client.query(`CREATE TABLE ${id(schema, "journal_entry")} (
    account_id text NOT NULL,
    seq bigint NOT NULL,
    id text NOT NULL,
    payload jsonb NOT NULL,
    PRIMARY KEY (account_id, seq),
    UNIQUE (account_id, id))`)
  await client.query(`CREATE INDEX journal_entry_key_idx ON ${id(schema, "journal_entry")}
    (account_id, (payload->>'correlationId'), seq)`)
  const checks = opts.constraints ? `,
    CHECK (remaining <= original),
    CHECK (remaining >= floor),
    CHECK (reserved <= remaining - floor)` : ""
  await client.query(`CREATE TABLE ${id(schema, "lot")} (
    account_id text NOT NULL,
    lot_id text NOT NULL,
    asset text NOT NULL,
    partition_id text NOT NULL,
    restriction jsonb NOT NULL,
    original bigint NOT NULL,
    remaining bigint NOT NULL,
    reserved bigint NOT NULL DEFAULT 0,
    floor bigint,
    expires_at bigint,
    peg_at_grant double precision,
    source_event_id text NOT NULL,
    created_at bigint NOT NULL,
    PRIMARY KEY (account_id, lot_id),
    CHECK (reserved >= 0)${checks})`)
  await client.query(`CREATE TABLE ${id(schema, "cap_entry")} (
    key text PRIMARY KEY,
    account_id text NOT NULL,
    category_id text NOT NULL,
    at bigint NOT NULL,
    credits double precision NOT NULL,
    provider_cost double precision NOT NULL)`)
}

/** One connection to a Postgres store: one client, one transaction at a time, the unit's transaction enlisted by AsyncLocalStorage. */
export class PgStorage implements StoragePort {
  private readonly unit = new AsyncLocalStorage<{ account: string }>()
  /** One transaction at a time on this connection: a concurrent caller waits for the running one. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly client: Client,
    private readonly schema: string,
    private readonly clock: ClockPort,
  ) {}

  private inUnit(accountId?: string): boolean {
    const u = this.unit.getStore()
    if (u === undefined) return false
    if (accountId !== undefined && u.account !== accountId) {
      throw new Error(`a unit is open for ${u.account}: another account (${accountId}) cannot be written inside it`)
    }
    return true
  }

  private serialized<T>(op: () => Promise<T>): Promise<T> {
    const out = this.queue.then(op)
    this.queue = out.catch(() => undefined)
    return out
  }

  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    this.inUnit(accountId)
    const res = await this.client.query(`SELECT payload FROM ${id(this.schema, "journal_entry")} WHERE account_id = $1 ORDER BY seq`, [accountId])
    return res.rows.map(r => r.payload as WalletEvent)
  }

  async loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]> {
    this.inUnit(accountId)
    const res = await this.client.query(
      `SELECT payload FROM ${id(this.schema, "journal_entry")}
       WHERE account_id = $1 AND payload->>'correlationId' = $2 ORDER BY seq`,
      [accountId, key],
    )
    return res.rows.map(r => r.payload as WalletEvent)
  }

  async loadLots(accountId: string): Promise<Lot[]> {
    this.inUnit(accountId)
    const res = await this.client.query(`SELECT * FROM ${id(this.schema, "lot")} WHERE account_id = $1 ORDER BY lot_id`, [accountId])
    const now = this.clock.nowMs()
    return res.rows.map((r: Record<string, unknown>) => {
      const lot: Lot = {
        id: String(r.lot_id),
        accountId: String(r.account_id),
        asset: r.asset as Lot["asset"],
        partitionId: r.partition_id as Lot["partitionId"],
        restriction: (r.restriction ?? []) as Lot["restriction"],
        original: Number(r.original),
        remaining: Number(r.remaining),
        reserved: Number(r.reserved),
        ...(r.floor === null ? { floor: null } : { floor: Number(r.floor) }),
        ...(r.expires_at === null ? {} : { expiresAt: Number(r.expires_at) }),
        ...(r.peg_at_grant === null ? {} : { pegAtGrant: Number(r.peg_at_grant) }),
        sourceEventId: String(r.source_event_id),
        status: "active",
        createdAt: Number(r.created_at),
      }
      lot.status = (lot.remaining <= floorOf(lot.floor) ? "exhausted" : lot.expiresAt !== undefined && lot.expiresAt <= now ? "expired" : "active") as LotStatus
      return lot
    })
  }

  async spendableBalance(accountId: string, asset: string): Promise<number> {
    this.inUnit(accountId)
    const res = await this.client.query(
      `SELECT COALESCE(SUM(remaining - reserved), 0) AS total FROM ${id(this.schema, "lot")}
       WHERE account_id = $1 AND asset = $2 AND (expires_at IS NULL OR expires_at > $3)`,
      [accountId, asset, this.clock.nowMs()],
    )
    return Number(res.rows[0]!.total)
  }

  async commit(accountId: string, events: readonly WalletEvent[]): Promise<void> {
    if (this.inUnit(accountId)) {
      // The write enlists in the running unit's transaction: it lands when the
      // unit ends, or not at all when the unit throws.
      await this.apply(this.client, accountId, events)
      return
    }
    await this.serialized(async () => {
      await this.client.query("BEGIN")
      try {
        await this.lockAccount(accountId)
        await this.apply(this.client, accountId, events)
        await this.client.query("COMMIT")
      } catch (e) {
        await this.client.query("ROLLBACK").catch(() => undefined)
        throw e
      }
    })
  }

  async commitAcross(entries: ReadonlyArray<{ accountId: string; events: readonly WalletEvent[] }>): Promise<void> {
    const inUnit = this.unit.getStore()
    if (inUnit !== undefined) {
      throw new Error(`a unit is open for ${inUnit.account}: a multi-account commit cannot run inside it`)
    }
    await this.serialized(async () => {
      await this.client.query("BEGIN")
      try {
        for (const accountId of [...new Set(entries.map(x => x.accountId))].sort()) await this.lockAccount(accountId)
        for (const { accountId, events } of entries) await this.apply(this.client, accountId, events)
        await this.client.query("COMMIT")
      } catch (e) {
        await this.client.query("ROLLBACK").catch(() => undefined)
        throw e
      }
    })
  }

  async withAccount<T>(accountId: string, unit: () => Promise<T>): Promise<T> {
    if (this.inUnit(accountId)) return unit()
    return this.serialized(async () => {
      await this.client.query("BEGIN")
      try {
        await this.lockAccount(accountId)
        const out = await this.unit.run({ account: accountId }, unit)
        await this.client.query("COMMIT")
        return out
      } catch (e) {
        await this.client.query("ROLLBACK").catch(() => undefined)
        throw e
      }
    })
  }

  /** The account row, held for the rest of the transaction: the per-account serialization. */
  private async lockAccount(accountId: string): Promise<void> {
    await this.client.query(`INSERT INTO ${id(this.schema, "account_row")} (account_id) VALUES ($1) ON CONFLICT DO NOTHING`, [accountId])
    await this.client.query(`SELECT account_id FROM ${id(this.schema, "account_row")} WHERE account_id = $1 FOR UPDATE`, [accountId])
  }

  /** Journal append plus lot projection, inside the caller's transaction. The table constraints are the guard. */
  private async apply(client: Client, accountId: string, events: readonly WalletEvent[]): Promise<void> {
    for (const e of events) {
      await client.query(
        `INSERT INTO ${id(this.schema, "journal_entry")} (account_id, seq, id, payload)
         VALUES ($1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM ${id(this.schema, "journal_entry")} WHERE account_id = $1), $2, $3::jsonb)`,
        [accountId, e.id, JSON.stringify(e)],
      )
      switch (e.kind) {
        case "mint":
        case "convert_in":
          await client.query(
            `INSERT INTO ${id(this.schema, "lot")} (account_id, lot_id, asset, partition_id, restriction, original, remaining, reserved, floor, expires_at, peg_at_grant, source_event_id, created_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6, 0, $7, $8, $9, $10, $11)`,
            [accountId, e.lotId, e.asset, e.partitionId, JSON.stringify(e.restriction ?? []), e.amount, e.floor === undefined ? 0 : e.floor, e.expiresAt ?? null, e.pegAtGrant ?? null, e.id, e.occurredAt],
          )
          break
        case "burn":
        case "convert_out":
        case "transfer":
          await this.updateLot(client, accountId, e, "remaining = remaining - $3")
          break
        case "repay": {
          // STORE-REPAY-GUARD: a short lot only, and its remaining stays at most 0.
          const res = await client.query(
            `UPDATE ${id(this.schema, "lot")} SET remaining = remaining + $3
             WHERE account_id = $1 AND lot_id = $2 AND (floor IS NULL OR floor < 0) AND remaining + $3 <= 0`,
            [accountId, e.lotId, e.amount],
          )
          if (res.rowCount !== 1) throw new Error(`repay refused on lot ${e.lotId}`)
          break
        }
        case "reserve":
          await this.updateLot(client, accountId, e, "reserved = reserved + $3")
          break
        case "capture":
          await this.updateLot(client, accountId, e, "remaining = remaining - $3, reserved = reserved - $3")
          break
        case "release":
          await this.updateLot(client, accountId, e, "reserved = reserved - $3")
          break
      }
    }
  }

  private async updateLot(client: Client, accountId: string, e: WalletEvent, set: string): Promise<void> {
    const res = await client.query(`UPDATE ${id(this.schema, "lot")} SET ${set} WHERE account_id = $1 AND lot_id = $2`, [accountId, e.lotId, e.amount])
    if (res.rowCount !== 1) throw new Error(`unknown lot ${e.lotId} on ${accountId}`)
  }
}

/** The cap counters of clause 1 over the same database: idempotent by key, atomic through the UNIQUE and ON CONFLICT. */
export class PgCapMeter implements CapMeter {
  constructor(
    private readonly client: Client,
    private readonly schema: string,
  ) {}
  async add(entry: CapEntry): Promise<void> {
    await this.client.query(
      `INSERT INTO ${id(this.schema, "cap_entry")} (key, account_id, category_id, at, credits, provider_cost)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (key) DO NOTHING`,
      [entry.key, entry.accountId, entry.categoryId, entry.at, entry.credits, entry.providerCost],
    )
  }
  async has(key: string): Promise<boolean> {
    const res = await this.client.query(`SELECT 1 FROM ${id(this.schema, "cap_entry")} WHERE key = $1`, [key])
    return (res.rowCount ?? 0) > 0
  }
  async sum(q: CapQuery): Promise<number> {
    const col = q.measure === "credits" ? "credits" : "provider_cost"
    const res = await this.client.query(
      `SELECT COALESCE(SUM(${col}), 0) AS total FROM ${id(this.schema, "cap_entry")}
       WHERE at >= $1 AND ($2::text IS NULL OR account_id = $2) AND ($3::text[] IS NULL OR category_id = ANY($3)) AND ($4::text IS NULL OR key <> $4)`,
      [q.since, q.accountId ?? null, q.categories ? [...q.categories] : null, q.excludeKey ?? null],
    )
    return Number(res.rows[0]!.total)
  }
}

/** One store for a run of the contract cases: a schema, two connections to it, and its cleanup. */
export interface PgStoreHarness {
  schema: string
  /** Two connections over the one backing. */
  connect(): { a: PgStorage; b: PgStorage }
  /** The cap counters, as two meters over the same tables. */
  caps(): { a: PgCapMeter; b: PgCapMeter }
  /** Empty every table: each case starts on a clean store. */
  reset(): Promise<void>
  close(): Promise<void>
}

export async function pgStoreHarness(url: string, clock: ClockPort, opts: PgSchemaOptions): Promise<PgStoreHarness> {
  const schema = `store_contract_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const admin = new Client({ connectionString: url })
  await admin.connect()
  await createPgSchema(admin, schema, opts)
  const [a, b] = await Promise.all([new Client({ connectionString: url }), new Client({ connectionString: url })])
  await Promise.all([a.connect(), b.connect()])
  return {
    schema,
    connect: () => ({ a: new PgStorage(a, schema, clock), b: new PgStorage(b, schema, clock) }),
    caps: () => ({ a: new PgCapMeter(a, schema), b: new PgCapMeter(b, schema) }),
    reset: async () => {
      await admin.query(`TRUNCATE ${id(schema, "journal_entry")}, ${id(schema, "lot")}, ${id(schema, "account_row")}, ${id(schema, "cap_entry")}`)
    },
    close: async () => {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      await Promise.all([a.end(), b.end()])
      await admin.end()
    },
  }
}
