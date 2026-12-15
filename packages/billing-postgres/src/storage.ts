import { AsyncLocalStorage } from "node:async_hooks"
import type { Pool, PoolClient } from "pg"
import { floorOf, type Lot, type LotStatus, type WalletEvent } from "@agentproto/wallet"
import type { ClockPort, StoragePort } from "@agentproto/wallet/ports"
import type { OpenReservation, ReservationsIndex } from "@agentproto/billing/spend"
import type { Queryable } from "./queryable.js"
import { namespace, type PostgresNamespace } from "./migrations.js"

export interface PostgresStorageOptions extends PostgresNamespace {
  /** Read by the lot status and the spendable balance (expiry is computed at the read, never written). */
  clock: ClockPort
}

/** The running unit of the async chain: its account and the connection whose transaction holds the account row. */
export interface PostgresUnit {
  accountId: string
  client: Queryable
}

/** A stored integer above the safe range cannot be read back exactly: refuse rather than round. */
function safe(value: string | number, what: string): number {
  const n = Number(value)
  if (!Number.isSafeInteger(n)) throw new RangeError(`Stored ${what} is not a safe integer: ${String(value)}`)
  return n
}

/** Every integer the event writes must be a safe integer: a bigint beyond 2^53 would poison the reads of the account. */
function assertSafeEvent(e: WalletEvent): void {
  const fields: Array<[string, unknown]> = [["amount", e.amount], ["occurredAt", e.occurredAt]]
  if (e.kind === "mint" || e.kind === "convert_in") {
    if (e.expiresAt !== undefined) fields.push(["expiresAt", e.expiresAt])
    if (typeof e.floor === "number") fields.push(["floor", e.floor])
  }
  for (const [name, value] of fields) {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw new RangeError(`event ${e.id}: ${name} is not a safe integer: ${String(value)}`)
    }
  }
}

interface LotRow {
  lot_id: string
  account_id: string
  asset: string
  partition_id: string
  restriction: Lot["restriction"]
  original: string
  remaining: string
  reserved: string
  floor: string | null
  floor_set: boolean
  expires_at: string | null
  peg_at_grant: number | null
  source_event_id: string
  created_at: string
}

/**
 * The AIP-49 journal and lot projection on Postgres (migration 0001). The table constraints are the guard:
 * `remaining >= floor`, `reserved <= remaining - floor`, `remaining <= original` (each vacuous on a NULL floor),
 * the lot primary key is "a lot is created once" and `UNIQUE (account_id, id)` is "an event writes once".
 *
 * One unit per account (A-UNIT): `withAccount` takes a connection from the pool, opens a READ COMMITTED
 * transaction and holds the account row (`SELECT ... FOR UPDATE`) until it ends. Reads and writes of the unit's
 * async chain join that transaction; everything else uses its own connection and waits on the account row.
 * Several accounts are always locked in sorted order.
 */
export class PostgresStoragePort implements StoragePort {
  private readonly names: ReturnType<typeof namespace>
  private readonly unit = new AsyncLocalStorage<{ accountId: string; client: PoolClient }>()

  private constructor(private readonly pool: Pool, private readonly clock: ClockPort, options: PostgresNamespace) {
    this.names = namespace(options)
  }

  static forPool(pool: Pool, options: PostgresStorageOptions): PostgresStoragePort {
    const { clock, ...ns } = options
    return new PostgresStoragePort(pool, clock, ns)
  }

  /** The unit running in this async chain, for a state store that shares the transaction. Undefined outside a unit. */
  currentUnit(): PostgresUnit | undefined {
    return this.unit.getStore()
  }

  private get journal() { return this.names.table("journal_entry") }
  private get lots() { return this.names.table("lot") }
  private get openReservations() { return this.names.table("open_reservation") }

  /** The unit's connection for its own account, the pool for a caller outside any unit; another account inside a unit is refused. */
  private reader(accountId: string): Queryable {
    const u = this.unit.getStore()
    if (u === undefined) return this.pool
    if (u.accountId !== accountId) {
      throw new Error(`a unit is open for ${u.accountId}: another account (${accountId}) cannot be used inside it`)
    }
    return u.client
  }

  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    const { rows } = await this.reader(accountId).query<{ payload: WalletEvent }>(
      `SELECT payload FROM ${this.journal} WHERE account_id = $1 ORDER BY seq`, [accountId])
    return rows.map(r => r.payload)
  }

  async loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]> {
    const { rows } = await this.reader(accountId).query<{ payload: WalletEvent }>(
      `SELECT payload FROM ${this.journal} WHERE account_id = $1 AND payload->>'correlationId' = $2 ORDER BY seq`, [accountId, key])
    return rows.map(r => r.payload)
  }

  async loadLots(accountId: string): Promise<Lot[]> {
    const { rows } = await this.reader(accountId).query<LotRow>(
      `SELECT * FROM ${this.lots} WHERE account_id = $1 ORDER BY created_seq`, [accountId])
    const now = this.clock.nowMs()
    return rows.map((r): Lot => {
      const lot: Lot = {
        id: r.lot_id,
        accountId: r.account_id,
        asset: r.asset as Lot["asset"],
        partitionId: r.partition_id as Lot["partitionId"],
        restriction: r.restriction,
        original: safe(r.original, "lot original"),
        remaining: safe(r.remaining, "lot remaining"),
        reserved: safe(r.reserved, "lot reserved"),
        // floor_set tells an absent floor (0, the normal lot) from a null one (no bound); the number is kept either way
        ...(r.floor_set ? { floor: r.floor === null ? null : safe(r.floor, "lot floor") } : {}),
        ...(r.expires_at === null ? {} : { expiresAt: safe(r.expires_at, "lot expiry") }),
        ...(r.peg_at_grant === null ? {} : { pegAtGrant: r.peg_at_grant }),
        sourceEventId: r.source_event_id,
        status: "active",
        createdAt: safe(r.created_at, "lot creation time"),
      }
      const status: LotStatus = lot.remaining <= floorOf(lot.floor) ? "exhausted" : lot.expiresAt !== undefined && lot.expiresAt <= now ? "expired" : "active"
      return { ...lot, status }
    })
  }

  async spendableBalance(accountId: string, asset: string): Promise<number> {
    const { rows } = await this.reader(accountId).query<{ total: string }>(
      `SELECT COALESCE(SUM(remaining - reserved), 0)::text AS total FROM ${this.lots}
       WHERE account_id = $1 AND asset = $2 AND (expires_at IS NULL OR expires_at > $3)`,
      [accountId, asset, this.clock.nowMs()])
    return safe(rows[0]!.total, "balance")
  }

  async commit(accountId: string, events: readonly WalletEvent[]): Promise<void> {
    const u = this.unit.getStore()
    if (u !== undefined) {
      this.reader(accountId)
      // A savepoint keeps the unit usable after a refusal: the refused commit writes nothing, the unit goes on.
      await u.client.query("SAVEPOINT commit_events")
      try {
        await this.apply(u.client, accountId, events)
        await u.client.query("RELEASE SAVEPOINT commit_events")
      } catch (error) {
        await u.client.query("ROLLBACK TO SAVEPOINT commit_events")
        throw error
      }
      return
    }
    await this.transaction(client => this.lockAndApply(client, [{ accountId, events }]))
  }

  async commitAcross(entries: ReadonlyArray<{ accountId: string; events: readonly WalletEvent[] }>): Promise<void> {
    const u = this.unit.getStore()
    if (u !== undefined) throw new Error(`a unit is open for ${u.accountId}: a multi-account commit cannot run inside it`)
    await this.transaction(client => this.lockAndApply(client, entries))
  }

  async withAccount<T>(accountId: string, unit: () => Promise<T>): Promise<T> {
    const running = this.unit.getStore()
    if (running !== undefined) {
      this.reader(accountId)
      return unit()
    }
    return this.transaction(async client => {
      await this.lockAccounts(client, [accountId])
      return this.unit.run({ accountId, client }, unit)
    })
  }

  /** One READ COMMITTED transaction on its own connection (a default of repeatable read would take the snapshot before the lock). */
  private async transaction<T>(body: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    let discard = false
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
      const out = await body(client)
      // On an aborted transaction (a pg error caught inside the unit) Postgres answers COMMIT with the tag
      // ROLLBACK and no error: nothing landed, so say so instead of returning a success.
      const done = await client.query("COMMIT")
      if (done.command === "ROLLBACK") {
        throw new Error("the transaction was aborted inside the unit: a database error was caught and the unit went on, nothing was written")
      }
      return out
    } catch (error) {
      await client.query("ROLLBACK").catch(() => { discard = true })
      throw error
    } finally {
      client.release(discard)
    }
  }

  /** The account rows, held until the transaction ends: the per-account serialization. Sorted, so two callers never deadlock. */
  private async lockAccounts(db: Queryable, accountIds: readonly string[]): Promise<void> {
    const ordered = [...new Set(accountIds)].sort()
    const rows = this.names.table("account_row")
    await db.query(`INSERT INTO ${rows} (account_id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, [ordered])
    for (const id of ordered) await db.query(`SELECT account_id FROM ${rows} WHERE account_id = $1 FOR UPDATE`, [id])
  }

  private async lockAndApply(client: PoolClient, entries: ReadonlyArray<{ accountId: string; events: readonly WalletEvent[] }>): Promise<void> {
    await this.lockAccounts(client, entries.map(e => e.accountId))
    for (const { accountId, events } of entries) await this.apply(client, accountId, events)
  }

  /** Journal append plus lot projection, inside the caller's transaction; the constraints refuse what the contract refuses. */
  private async apply(db: Queryable, accountId: string, events: readonly WalletEvent[]): Promise<void> {
    // Before any INSERT: an amount outside the safe range could never be read back (loadLots, spendableBalance refuse it).
    for (const e of events) assertSafeEvent(e)
    for (const e of events) {
      const { rows } = await db.query<{ seq: string }>(
        `INSERT INTO ${this.journal} (account_id, seq, id, payload)
         SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3::jsonb FROM ${this.journal} WHERE account_id = $1
         RETURNING seq`,
        [accountId, e.id, JSON.stringify(e)])
      switch (e.kind) {
        case "mint":
        case "convert_in": {
          // absent floor: 0 and floor_set false; null: NULL (no bound); a number: itself
          const floorSet = e.floor !== undefined
          await db.query(
            `INSERT INTO ${this.lots}
               (account_id, lot_id, asset, partition_id, restriction, original, remaining, reserved, floor, floor_set, expires_at, peg_at_grant, source_event_id, created_at, created_seq)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6, 0, $7, $8, $9, $10, $11, $12, $13)`,
            [accountId, e.lotId, e.asset, e.partitionId, JSON.stringify(e.restriction ?? []), e.amount,
              e.floor === undefined ? 0 : e.floor, floorSet, e.expiresAt ?? null, e.pegAtGrant ?? null, e.id, e.occurredAt, rows[0]!.seq])
          break
        }
        case "burn":
        case "convert_out":
        case "transfer":
          await this.updateLot(db, accountId, e, "remaining = remaining - $3")
          break
        case "repay": {
          // STORE-REPAY-GUARD: a short lot only, and its remaining stays at most 0.
          const res = await db.query(
            `UPDATE ${this.lots} SET remaining = remaining + $3
             WHERE account_id = $1 AND lot_id = $2 AND (floor_set AND (floor IS NULL OR floor < 0)) AND remaining + $3 <= 0`,
            [accountId, e.lotId, e.amount])
          if (res.rowCount !== 1) throw new Error(`repay refused on lot ${e.lotId}`)
          break
        }
        case "reserve":
          await this.updateLot(db, accountId, e, "reserved = reserved + $3")
          await this.openReservation(db, accountId, e)
          break
        case "capture":
          await this.updateLot(db, accountId, e, "remaining = remaining - $3, reserved = reserved - $3")
          await this.closeReservationIfSettled(db, accountId, e)
          break
        case "release":
          await this.updateLot(db, accountId, e, "reserved = reserved - $3")
          await this.closeReservationIfSettled(db, accountId, e)
          break
      }
    }
  }

  private async updateLot(db: Queryable, accountId: string, e: WalletEvent, set: string): Promise<void> {
    const res = await db.query(`UPDATE ${this.lots} SET ${set} WHERE account_id = $1 AND lot_id = $2`, [accountId, e.lotId, e.amount])
    if (res.rowCount !== 1) throw new Error(`unknown lot ${e.lotId} on ${accountId}`)
  }

  /** A reserve opens the hold's global sweep index row (idempotent per hold key). */
  private async openReservation(db: Queryable, accountId: string, e: WalletEvent): Promise<void> {
    const holdId = e.correlationId
    if (holdId === undefined) return
    await db.query(
      `INSERT INTO ${this.openReservations} (account_id, hold_id, occurred_at)
       VALUES ($1, $2, $3) ON CONFLICT (account_id, hold_id) DO NOTHING`,
      [accountId, holdId, e.occurredAt])
  }

  /** A capture/release closes the hold's sweep index row once reserves are fully settled. */
  private async closeReservationIfSettled(db: Queryable, accountId: string, e: WalletEvent): Promise<void> {
    const holdId = e.correlationId
    if (holdId === undefined) return
    const { rows } = await db.query<{ reserved: string; settled: string }>(
      `SELECT
         COALESCE(SUM(CASE WHEN payload->>'kind' = 'reserve' THEN (payload->>'amount')::numeric ELSE 0 END), 0)::text AS reserved,
         COALESCE(SUM(CASE WHEN payload->>'kind' IN ('capture', 'release') THEN (payload->>'amount')::numeric ELSE 0 END), 0)::text AS settled
       FROM ${this.journal}
       WHERE account_id = $1 AND payload->>'correlationId' = $2`,
      [accountId, holdId])
    const reserved = safe(rows[0]!.reserved, "reserved total")
    const settled = safe(rows[0]!.settled, "settled total")
    if (reserved > 0 && settled >= reserved) {
      await db.query(`DELETE FROM ${this.openReservations} WHERE account_id = $1 AND hold_id = $2`, [accountId, holdId])
    }
  }

  /** The global open-reservations index: every hold still open, across every account, oldest first. */
  async listOpenReservations(): Promise<OpenReservation[]> {
    const { rows } = await this.readerAll().query<{ account_id: string; hold_id: string; occurred_at: string }>(
      `SELECT account_id, hold_id, occurred_at FROM ${this.openReservations} ORDER BY occurred_at, account_id, hold_id`)
    return rows.map(r => ({ accountId: r.account_id, holdId: r.hold_id, occurredAt: safe(r.occurred_at, "open reservation occurredAt") }))
  }

  private readerAll(): Queryable {
    return this.unit.getStore()?.client ?? this.pool
  }
}
