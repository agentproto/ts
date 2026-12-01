/**
 * The reference implementation of the journal port (`StoragePort`), in
 * memory. It is what each clause of the port asks, written plainly: the
 * per-account unit (`withAccount`), the multi-account commit
 * (`commitAcross`), the targeted lookup (`loadEventsByKey`), the
 * open-reservations index, and the commit guard (`assertCommitGuard`) on
 * every write. One process, no durability: a host keeps its journal in its
 * own persistence, implements the same port, and proves it with the
 * contract cases of `@agentproto/billing/contract-tests`.
 */
import { assertCommitGuard, fold, spendableBalance, type Lot, type WalletEvent } from "@agentproto/wallet"
import type { ClockPort, StoragePort } from "@agentproto/wallet/ports"
import { AsyncLocalStorage } from "node:async_hooks"
import type { OpenReservation } from "../spend/index.js"

/**
 * The shared backing of several `InMemoryStorage` connections. One instance is
 * one store; every `InMemoryStorage` built over it is one connection to that
 * store - two connections over one `MemoryStore` simulate two processes, the
 * way the STORE-* storage contract cases play a store where an engine's
 * in-process queue cannot reach.
 */
export class MemoryStore {
  /** Journals by account, in occurrence order. */
  readonly journals = new Map<string, WalletEvent[]>()
  /** The per-account lock queue: the account row a unit or a commit holds. */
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
  }
}

export interface InMemoryStorageOptions {
  /** The shared backing: two connections over one `MemoryStore` share one store. */
  store?: MemoryStore
}

/** Journal in memory: folds on every read and runs the commit guard on every write, what any implementation of the port must do. */
export class InMemoryStorage implements StoragePort {
  private readonly store: MemoryStore
  /** The running unit of this connection: staged events, and the account they belong to. */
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
  constructor(private readonly clock: ClockPort, opts: InMemoryStorageOptions = {}) {
    this.store = opts.store ?? new MemoryStore()
  }
  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    this.assertInUnit(accountId)
    // Staged writes are visible only inside the running unit's own chain;
    // a reader outside it sees the committed journal only.
    const staged = this.unitContext.getStore() === accountId ? this.scope!.staged : []
    return [...(this.store.journals.get(accountId) ?? []), ...staged]
  }
  async loadLots(accountId: string): Promise<Lot[]> {
    return fold(await this.loadEvents(accountId), this.clock.nowMs())
  }
  async loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]> {
    // The targeted lookup (A-LOOKUP): the reference has no key index, so it
    // filters the journal; a store with an (account, correlationId) index
    // answers the same events from it (the STORE-KEY-LOOKUP exactness).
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
  async spendableBalance(accountId: string, asset: string): Promise<number> {
    return spendableBalance(fold(await this.loadEvents(accountId), this.clock.nowMs()), asset, this.clock.nowMs())
  }
  /**
   * One unit per account (STORE-CONC): the account is locked for the whole
   * unit, journal writes inside stage, and a throw drops them. The lock-mode
   * reference; the state-enlisting pair is `InMemoryTransactionalStore`.
   */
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
      const release = await this.store.lock(accountId)
      this.scope = { account: accountId, staged: [] }
      try {
        const out = await this.unitContext.run(accountId, unit)
        const staged = this.scope.staged
        this.guard(this.store.journals.get(accountId) ?? [], staged)
        this.store.apply(accountId, staged)
        return out
      } finally {
        this.scope = undefined
        release()
      }
    } finally {
      open()
    }
  }
  private assertInUnit(accountId: string): void {
    const inUnit = this.unitContext.getStore()
    if (inUnit !== undefined && inUnit !== accountId) {
      throw new Error(`a unit is open for ${inUnit}: another account (${accountId}) cannot be written inside it`)
    }
  }
  /** The commit guard (`assertCommitGuard`), on the journal the write's own transaction reads. */
  private guard(have: WalletEvent[], events: readonly WalletEvent[]): void {
    assertCommitGuard(have, events, this.clock.nowMs())
  }
  /**
   * The multi-account commit (amendment A-ATOMIC), the way a transactional
   * adapter must do it: the events of every account land together or none does.
   * Everything is validated on the merged journals first, so a failure writes
   * nothing anywhere. The per-account serialization is one and the same: it
   * takes every touched account's lock (sorted, so two multi-account commits
   * cannot deadlock), which is the lock a `withAccount` unit holds (STORE-CONC),
   * and it is refused inside a running unit, which writes one account.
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
      const next = new Map<string, WalletEvent[]>()
      for (const [accountId, add] of merged) {
        const have = this.store.journals.get(accountId) ?? []
        // The same guard as `commit`, per account: duplicate event ids, a lot
        // created once, then the fold validator. Validating every leg before
        // applying any is what keeps the failure all-or-nothing.
        this.guard(have, add)
        next.set(accountId, [...have, ...add])
      }
      for (const [accountId, journal] of next) this.store.journals.set(accountId, journal)
    } finally {
      for (const release of releases.reverse()) release()
    }
  }
  /**
   * The open-reservations index (the host application's sweep index): every
   * hold that is still open, across every account, oldest first. In memory it
   * reads the journals; a real store answers from an index of open holds
   * (status, age), never by scanning every journal.
   */
  async listOpenReservations(): Promise<OpenReservation[]> {
    const out: OpenReservation[] = []
    for (const [accountId, events] of this.store.journals) {
      const closed = new Set(events.filter(e => e.kind === "capture" || e.kind === "release").map(e => e.correlationId))
      const seen = new Set<string>()
      for (const e of events) {
        if (e.kind !== "reserve" || !e.correlationId || closed.has(e.correlationId) || seen.has(e.correlationId)) continue
        seen.add(e.correlationId)
        out.push({ accountId, holdId: e.correlationId, occurredAt: e.occurredAt })
      }
    }
    return out.sort((a, b) => a.occurredAt - b.occurredAt)
  }
  /** Spend `amount` of `asset` from the account's lots, oldest expiry first (a test helper, not the coalescing policy). */
  async spend(accountId: string, asset: string, amount: number, id: string): Promise<void> {
    const now = this.clock.nowMs()
    let need = amount
    const events: WalletEvent[] = []
    const lots = (await this.loadLots(accountId))
      .filter(l => l.asset === asset && !(l.expiresAt !== undefined && l.expiresAt <= now) && l.remaining - l.reserved > 0)
      .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) || a.createdAt - b.createdAt)
    for (const l of lots) {
      if (need <= 0) break
      const take = Math.min(need, l.remaining - l.reserved)
      events.push({ id: `${id}:${l.id}`, accountId, kind: "burn", asset, partitionId: l.partitionId, restriction: l.restriction, amount: take, lotId: l.id, occurredAt: now })
      need -= take
    }
    if (need > 0) throw new Error(`cannot spend ${amount}, ${need} short`)
    await this.commit(accountId, events)
  }
}
