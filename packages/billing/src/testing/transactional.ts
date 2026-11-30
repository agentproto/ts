/**
 * The reference transactional pair: ONE object that is both the `StoragePort`
 * and the `BillingStateStore`, so every state write made inside a
 * `withAccount` unit enlists in its transaction (STORE-CONC). The journal, the
 * periods, the accesses, the payment-to-account link and the deferred facts
 * all land together when the unit ends, or nothing lands when it throws: a
 * host that wires its own storage and state over one database gets the same
 * contract by construction.
 *
 *     const store = new InMemoryTransactionalStore(clock)
 *     const deps = { manifest, storage: store, clock, state: store }
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { fold, spendableBalance, type Lot, type WalletEvent } from "@agentproto/wallet"
import type { ClockPort, StoragePort } from "@agentproto/wallet/ports"
import type { AccessRecord, BillingStateStore, CheckoutQuote, DeferredFact, PeriodRecord } from "../ports.js"

const clonePeriod = (p: PeriodRecord): PeriodRecord => ({ ...p, given: [...p.given], features: [...p.features] })
const deferredKey = (fact: DeferredFact): string => `${fact.type}:${fact.movement}:${fact.type === "dispute" ? fact.status : ""}`

/** One staged state cell: a value, or its deletion. */
type Cell<T> = { deleted: true } | { deleted: false; value: T }

/** The unit's staging: journal events, plus the overlay of every state write made inside. */
interface UnitScope {
  account: string
  events: WalletEvent[]
  periods: Map<string, Cell<PeriodRecord>>
  access: Map<string, Cell<AccessRecord>>
  payments: Map<string, Cell<string>>
  /** Deferred facts per movement, staged as whole replacements. */
  deferred: Map<string, Map<string, DeferredFact>>
}

export class InMemoryTransactionalStore implements StoragePort, BillingStateStore {
  private journals = new Map<string, WalletEvent[]>()
  private periods = new Map<string, PeriodRecord>()
  private access = new Map<string, AccessRecord>()
  private payments = new Map<string, string>()
  private deferred = new Map<string, Map<string, DeferredFact>>()
  private locks = new Map<string, Promise<void>>()
  private scope: UnitScope | undefined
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

  constructor(private readonly clock: ClockPort) {}

  // ── journal (StoragePort) ─────────────────────────────────────────────

  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    this.assertInUnit(accountId)
    // Staged writes are visible only inside the running unit's own chain;
    // a reader outside it sees the committed journal only.
    const staged = this.unitContext.getStore() === accountId ? this.scope!.events : []
    return [...(this.journals.get(accountId) ?? []), ...staged]
  }

  async loadLots(accountId: string): Promise<Lot[]> {
    return fold(await this.loadEvents(accountId), this.clock.nowMs())
  }

  async loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]> {
    // The targeted lookup (A-LOOKUP) on the reference transactional pair: no
    // key index, so the journal is filtered — a store with an index answers
    // the same events from it, and sees the unit's staged writes either way.
    this.assertInUnit(accountId)
    return (await this.loadEvents(accountId)).filter(e => e.correlationId === key)
  }

  async commit(accountId: string, events: readonly WalletEvent[]): Promise<void> {
    // A write from inside the running unit's own chain enlists in it; the
    // unit flush validates again.
    if (this.unitContext.getStore() !== undefined) {
      this.assertInUnit(accountId)
      this.guard([...(this.journals.get(accountId) ?? []), ...this.scope!.events], events)
      this.scope!.events.push(...events)
      return
    }
    // A concurrent caller of this connection is not inside the running unit:
    // one transaction at a time, its write waits for the unit to end, then
    // takes the account lock like any bare commit.
    if (this.scope) await this.unitQueue
    const release = await this.lock(accountId)
    try {
      this.guard(this.journals.get(accountId) ?? [], events)
      this.journals.set(accountId, [...(this.journals.get(accountId) ?? []), ...events])
    } finally {
      release()
    }
  }

  async spendableBalance(accountId: string, asset: string): Promise<number> {
    return spendableBalance(fold(await this.loadEvents(accountId), this.clock.nowMs()), asset, this.clock.nowMs())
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
      const release = await this.lock(accountId)
      this.scope = { account: accountId, events: [], periods: new Map(), access: new Map(), payments: new Map(), deferred: new Map() }
      try {
        const out = await this.unitContext.run(accountId, unit)
        const s = this.scope
        this.guard(this.journals.get(accountId) ?? [], s.events)
        this.journals.set(accountId, [...(this.journals.get(accountId) ?? []), ...s.events])
        for (const [id, cell] of s.periods) {
          if (cell.deleted) this.periods.delete(id)
          else this.periods.set(id, clonePeriod(cell.value))
        }
        for (const [id, cell] of s.access) {
          if (cell.deleted) this.access.delete(id)
          else this.access.set(id, { ...cell.value })
        }
        for (const [movement, cell] of s.payments) {
          if (cell.deleted) this.payments.delete(movement)
          else this.payments.set(movement, cell.value)
        }
        for (const [movement, facts] of s.deferred) {
          if (facts.size === 0) this.deferred.delete(movement)
          else this.deferred.set(movement, new Map(facts))
        }
        return out
      } finally {
        this.scope = undefined
        release()
      }
    } finally {
      open()
    }
  }

  // ── state (BillingStateStore) ────────────────────────────────────────

  /** True inside the running unit's own chain: the call enlists in its transaction. */
  private inUnit(): boolean {
    return this.unitContext.getStore() !== undefined
  }

  /** A caller from outside the running unit's chain waits for its transaction to end. */
  private async waitUnit(): Promise<void> {
    if (this.scope) await this.unitQueue
  }

  async putPeriod(p: PeriodRecord): Promise<void> {
    if (this.inUnit()) {
      this.scope!.periods.set(p.id, { deleted: false, value: clonePeriod(p) })
      return
    }
    await this.waitUnit()
    this.periods.set(p.id, clonePeriod(p))
  }

  async getPeriod(id: string): Promise<PeriodRecord | null> {
    const staged = this.inUnit() ? this.scope!.periods.get(id) : undefined
    if (staged !== undefined) return staged.deleted ? null : clonePeriod(staged.value)
    const p = this.periods.get(id)
    return p ? clonePeriod(p) : null
  }

  async listPeriods(filter?: { accountId?: string; offerId?: string }): Promise<PeriodRecord[]> {
    const ids = new Set([...this.periods.keys(), ...(this.inUnit() ? this.scope!.periods.keys() : [])])
    const out: PeriodRecord[] = []
    for (const id of ids) {
      const p = await this.getPeriod(id)
      if (!p) continue
      if (filter?.accountId && p.accountId !== filter.accountId) continue
      if (filter?.offerId && p.offerId !== filter.offerId) continue
      out.push(clonePeriod(p))
    }
    return out.sort((a, b) => a.endAt - b.endAt)
  }

  private quotes = new Map<string, CheckoutQuote>()
  /** Written at once, outside any unit: a quote exists before the payment that confirms it. */
  async putQuote(q: CheckoutQuote): Promise<void> {
    if (!this.quotes.has(q.id)) this.quotes.set(q.id, { ...q })
  }
  async getQuote(id: string): Promise<CheckoutQuote | null> {
    const q = this.quotes.get(id)
    return q ? { ...q } : null
  }

  async putPayment(movement: string, accountId: string): Promise<void> {
    if (this.inUnit()) {
      this.scope!.payments.set(movement, { deleted: false, value: accountId })
      return
    }
    await this.waitUnit()
    this.payments.set(movement, accountId)
  }

  async paymentAccount(movement: string): Promise<string | null> {
    const staged = this.inUnit() ? this.scope!.payments.get(movement) : undefined
    if (staged !== undefined) return staged.deleted ? null : staged.value
    return this.payments.get(movement) ?? null
  }

  async putAccess(a: AccessRecord): Promise<void> {
    if (this.inUnit()) {
      this.scope!.access.set(a.id, { deleted: false, value: { ...a } })
      return
    }
    await this.waitUnit()
    this.access.set(a.id, { ...a })
  }

  async getAccess(id: string): Promise<AccessRecord | null> {
    const staged = this.inUnit() ? this.scope!.access.get(id) : undefined
    if (staged !== undefined) return staged.deleted ? null : { ...staged.value }
    const a = this.access.get(id)
    return a ? { ...a } : null
  }

  async listAccess(accountId: string): Promise<AccessRecord[]> {
    const ids = new Set([...this.access.keys(), ...(this.inUnit() ? this.scope!.access.keys() : [])])
    const out: AccessRecord[] = []
    for (const id of ids) {
      const a = await this.getAccess(id)
      if (a && a.accountId === accountId) out.push(a)
    }
    return out
  }

  async deferFact(paymentMovement: string, fact: DeferredFact): Promise<void> {
    if (this.inUnit()) {
      const facts = new Map(this.effectiveDeferred(paymentMovement))
      facts.set(deferredKey(fact), { ...fact })
      this.scope!.deferred.set(paymentMovement, facts)
      return
    }
    await this.waitUnit()
    const kept = this.deferred.get(paymentMovement) ?? new Map<string, DeferredFact>()
    kept.set(deferredKey(fact), { ...fact })
    this.deferred.set(paymentMovement, kept)
  }

  async takeDeferred(paymentMovement: string): Promise<DeferredFact[]> {
    if (this.inUnit()) {
      const facts = [...this.effectiveDeferred(paymentMovement).values()]
      this.scope!.deferred.set(paymentMovement, new Map())
      return facts.map(f => ({ ...f }))
    }
    await this.waitUnit()
    const facts = [...(this.deferred.get(paymentMovement)?.values() ?? [])].map(f => ({ ...f }))
    this.deferred.delete(paymentMovement)
    return facts
  }

  private effectiveDeferred(paymentMovement: string): Map<string, DeferredFact> {
    const staged = this.inUnit() ? this.scope!.deferred.get(paymentMovement) : undefined
    if (staged !== undefined) return staged
    return this.deferred.get(paymentMovement) ?? new Map<string, DeferredFact>()
  }

  // ── internals ────────────────────────────────────────────────────────

  private assertInUnit(accountId: string): void {
    const inUnit = this.unitContext.getStore()
    if (inUnit !== undefined && inUnit !== accountId) {
      throw new Error(`a unit is open for ${inUnit}: another account (${accountId}) cannot be written inside it`)
    }
  }

  private async lock(accountId: string): Promise<() => void> {
    const prev = this.locks.get(accountId) ?? Promise.resolve()
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    this.locks.set(accountId, prev.then(() => held))
    await prev
    return release
  }

  private guard(have: WalletEvent[], events: readonly WalletEvent[]): void {
    const ids = new Set(have.map(e => e.id))
    for (const e of events) if (ids.has(e.id)) throw new Error(`duplicate event id ${e.id}`)
    const lotIds = new Set(have.filter(e => e.kind === "mint" || e.kind === "convert_in").map(e => e.lotId))
    for (const e of events) {
      if (e.kind !== "mint" && e.kind !== "convert_in") continue
      if (lotIds.has(e.lotId)) throw new Error(`lot ${e.lotId} already exists`)
      lotIds.add(e.lotId)
    }
    for (const lot of fold([...have, ...events], this.clock.nowMs())) {
      if (lot.remaining - lot.reserved < (lot.floor === undefined ? 0 : (lot.floor ?? -Infinity))) throw new Error(`overdraw on lot ${lot.id}`)
      if (lot.reserved < 0) throw new Error(`negative hold on lot ${lot.id}`)
    }
  }
}
