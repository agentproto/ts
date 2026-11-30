import { AsyncLocalStorage } from "node:async_hooks"
import type { Lot, WalletEvent } from "../fold.js"
import { fold, floorOf, spendableBalance } from "../fold.js"
import type { AssetRef } from "../asset.js"
import type { StoragePort } from "../ports/storage.port.js"

/**
 * The shared backing of several `InMemoryStorage` connections. One instance is
 * one store; every `InMemoryStorage` built over it is one connection to that
 * store — two connections over one `MemoryStore` simulate two processes, the
 * way the STORE-CONC cases play the per-account unit where an engine's
 * in-process queue cannot reach.
 *
 * It holds the journals, the per-account journal version (the optimistic
 * variant's conflict token) and the per-account locks (the row-lock variant):
 * whatever lives here is shared by every connection.
 */
export class MemoryStore {
  /** Journals by account, in occurrence order. */
  readonly journals = new Map<string, WalletEvent[]>()
  /** Journal version per account: bumped by every applied write. */
  readonly versions = new Map<string, number>()
  /** The per-account lock queue: the account row, taken by a unit. */
  private readonly locks = new Map<string, Promise<void>>()

  async lock(accountId: string): Promise<() => void> {
    const prev = this.locks.get(accountId) ?? Promise.resolve()
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    this.locks.set(accountId, prev.then(() => held))
    await prev
    return release
  }

  apply(accountId: string, events: readonly WalletEvent[]): void {
    this.journals.set(accountId, [...(this.journals.get(accountId) ?? []), ...events])
    this.versions.set(accountId, (this.versions.get(accountId) ?? 0) + 1)
  }
}

/** How a unit serializes: `lock` (the account row) or `version` (optimistic, re-runs the body). */
export type UnitMode = "lock" | "version"

export interface InMemoryStorageOptions {
  /** The shared backing: two connections over one `MemoryStore` share one store. */
  store?: MemoryStore
  /** The unit's serialization mechanism. Default `lock`. `version` holds no lock and re-runs the body on conflict. */
  unitMode?: UnitMode
  /** In `version` mode, how many times a losing unit re-runs its body before giving up. Default 5. */
  maxRetries?: number
}

/**
 * Minimal in-memory StoragePort — folds the journal on every read and enforces
 * the commit contract on write: never below the lot's floor, a null floor
 * disables the guard, a mint on an existing lot is refused. Mirrors what the
 * Postgres adapter must enforce, serialized per account, plus the one unit of
 * work per account of `withAccount` (STORE-CONC): staged writes inside a unit,
 * all-or-nothing at its end, re-entrant on the same account, and the two
 * serialization mechanisms an adapter may choose between — the per-account
 * lock held for the whole unit, or the journal version checked at flush with
 * the unit body re-run.
 */
export class InMemoryStorage implements StoragePort {
  private readonly store: MemoryStore
  private readonly unitMode: UnitMode
  private readonly maxRetries: number
  /** The running unit of THIS connection: staged events, and the account they belong to. */
  private scope: { account: string; staged: WalletEvent[] } | undefined
  /**
   * Units of this connection run one at a time, the way one database
   * connection runs one transaction: a second unit WAITS for the running one
   * instead of clobbering its scope. A pool-backed adapter gives each unit
   * its own connection and they run in parallel; the per-account
   * serialization they share is unchanged.
   */
  private unitQueue: Promise<void> = Promise.resolve()
  /**
   * The account of the running unit WHOSE CHAIN we are in, or undefined
   * outside every unit: only a call from inside the unit's own async chain is
   * a nested call (it joins the same account, is refused on another); a call
   * from a concurrent, unrelated caller is not nested, whatever the timing,
   * and waits on the connection's queue.
   */
  private readonly unitContext = new AsyncLocalStorage<string>()

  constructor(
    private readonly now: number,
    opts: InMemoryStorageOptions = {},
  ) {
    this.store = opts.store ?? new MemoryStore()
    this.unitMode = opts.unitMode ?? "lock"
    this.maxRetries = opts.maxRetries ?? 5
  }

  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    this.assertInUnit(accountId)
    // Staged writes are visible only inside the running unit's own chain;
    // a reader outside it sees the committed journal only.
    const staged = this.unitContext.getStore() === accountId ? this.scope!.staged : []
    return [...(this.store.journals.get(accountId) ?? []), ...staged]
  }

  async loadLots(accountId: string): Promise<Lot[]> {
    return fold(await this.loadEvents(accountId), this.now)
  }

  async loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]> {
    // The targeted lookup (A-LOOKUP): the reference adapter has no key index,
    // so it filters the journal — a store with an (account, correlationId)
    // index answers the same events from it, and the answer must agree with a
    // full read (that exactness is the STORE-KEY-LOOKUP case).
    this.assertInUnit(accountId)
    return (await this.loadEvents(accountId)).filter(e => e.correlationId === key)
  }

  async commit(accountId: string, events: readonly WalletEvent[]): Promise<void> {
    // A write from inside the running unit's own chain enlists in it; the
    // unit flush validates again.
    if (this.unitContext.getStore() !== undefined) {
      this.assertInUnit(accountId)
      this.guard([...(this.store.journals.get(accountId) ?? []), ...this.scope!.staged], events)
      this.scope!.staged.push(...events)
      return
    }
    // A concurrent caller of this connection is not inside the running unit:
    // one transaction at a time, its write waits for the unit to end, then
    // takes the account lock like any bare commit.
    if (this.scope) await this.unitQueue
    const release = await this.store.lock(accountId)
    try {
      this.guard(this.store.journals.get(accountId) ?? [], events)
      this.store.apply(accountId, events)
    } finally {
      release()
    }
  }

  async spendableBalance(accountId: string, asset: AssetRef): Promise<number> {
    return spendableBalance(fold(await this.loadEvents(accountId), this.now), asset, this.now)
  }

  /**
   * The multi-account commit (amendment A-ATOMIC), on the same per-account
   * serialization as the units: it takes every touched account's lock (sorted,
   * so two multi-account commits cannot deadlock), which is the lock a
   * `withAccount` unit holds, and refuses to run inside a unit, which writes
   * one account. Every account's version moves, so a racing version-mode unit
   * re-runs. A failure validates on the merged journals first and writes
   * nothing anywhere.
   */
  async commitAcross(entries: ReadonlyArray<{ accountId: string; events: readonly WalletEvent[] }>): Promise<void> {
    if (this.unitContext.getStore() !== undefined) {
      throw new Error(`a unit is open for ${this.unitContext.getStore()}: a multi-account commit cannot run inside it`)
    }
    // Not inside a unit: a concurrent caller waits for the running unit's
    // transaction first, one at a time on this connection.
    if (this.scope) await this.unitQueue
    const merged = new Map<string, WalletEvent[]>()
    for (const { accountId, events } of entries) merged.set(accountId, [...(merged.get(accountId) ?? []), ...events])
    const releases: (() => void)[] = []
    try {
      for (const accountId of [...merged.keys()].sort()) releases.push(await this.store.lock(accountId))
      for (const [accountId, add] of merged) this.guard(this.store.journals.get(accountId) ?? [], add)
      for (const [accountId, add] of merged) this.store.apply(accountId, add)
    } finally {
      for (const release of releases.reverse()) release()
    }
  }

  async withAccount<T>(accountId: string, unit: () => Promise<T>): Promise<T> {
    // A true nested call, from inside the running unit's own chain: the same
    // account joins it, another account is refused (a unit writes one account).
    const inUnit = this.unitContext.getStore()
    if (inUnit !== undefined) {
      if (inUnit !== accountId) {
        throw new Error(`a unit is open for ${inUnit}: another account (${accountId}) cannot be written inside it`)
      }
      return unit()
    }
    // Every other call is a concurrent caller, whatever the timing: one unit
    // at a time on this connection, the second waits, it never clobbers the
    // running one's scope.
    const prev = this.unitQueue
    let open!: () => void
    this.unitQueue = new Promise<void>(resolve => (open = resolve))
    await prev
    try {
      return this.unitMode === "version" ? await this.versionUnit(accountId, unit) : await this.lockUnit(accountId, unit)
    } finally {
      open()
    }
  }

  /** The storage guard, on the journal the write would produce: the three clauses of `commit`. */
  private guard(have: readonly WalletEvent[], events: readonly WalletEvent[]): void {
    const lotIds = new Set(have.filter(e => e.kind === "mint" || e.kind === "convert_in").map(e => e.lotId))
    for (const e of events) {
      if (e.kind !== "mint" && e.kind !== "convert_in") continue
      if (lotIds.has(e.lotId)) throw new Error(`lot ${e.lotId} already exists`)
      lotIds.add(e.lotId)
    }
    // STORE-REPAY-GUARD, event by event: a short lot, and a remaining that stays at most 0.
    const seen = [...have]
    for (const e of events) {
      if (e.kind === "repay") {
        const lot = fold(seen, this.now).find(l => l.id === e.lotId)
        if (!lot) throw new Error(`repay on unknown lot ${e.lotId}`)
        if (lot.floor === undefined || (lot.floor !== null && lot.floor >= 0)) throw new Error(`repay on lot ${lot.id}: its floor is not short`)
        if (lot.remaining + e.amount > 0) throw new Error(`repay on lot ${lot.id} would pass above 0`)
      }
      seen.push(e)
    }
    for (const lot of fold([...have, ...events], this.now)) {
      if (lot.remaining - lot.reserved < floorOf(lot.floor)) throw new Error(`overdraw on lot ${lot.id}`)
    }
  }

  private assertInUnit(accountId: string): void {
    const inUnit = this.unitContext.getStore()
    if (inUnit !== undefined && inUnit !== accountId) {
      throw new Error(`a unit is open for ${inUnit}: another account (${accountId}) cannot be written inside it`)
    }
  }

  /** The account row held for the whole unit: every read and write happens under it. */
  private async lockUnit<T>(accountId: string, unit: () => Promise<T>): Promise<T> {
    const release = await this.store.lock(accountId)
    this.scope = { account: accountId, staged: [] }
    try {
      const out = await this.unitContext.run(accountId, unit)
      this.guard(this.store.journals.get(accountId) ?? [], this.scope.staged)
      this.store.apply(accountId, this.scope.staged)
      return out
    } finally {
      this.scope = undefined
      release()
    }
  }

  /**
   * No lock while the body runs; the journal's version, read at each attempt's
   * start, is checked at flush. A moved version means the account changed
   * under the attempt: the staged writes are dropped and the body re-runs
   * against the new journal, until it wins or the retries run out.
   */
  private async versionUnit<T>(accountId: string, unit: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const atStart = this.store.versions.get(accountId) ?? 0
      this.scope = { account: accountId, staged: [] }
      let out: T
      try {
        out = await this.unitContext.run(accountId, unit)
      } catch (e) {
        this.scope = undefined
        throw e
      }
      const staged = this.scope.staged
      this.scope = undefined
      const release = await this.store.lock(accountId)
      try {
        if ((this.store.versions.get(accountId) ?? 0) === atStart) {
          this.guard(this.store.journals.get(accountId) ?? [], staged)
          this.store.apply(accountId, staged)
          return out
        }
      } finally {
        release()
      }
      if (attempt >= this.maxRetries) throw new Error(`unit on ${accountId} lost its race ${this.maxRetries + 1} times: retries exhausted`)
    }
  }
}
