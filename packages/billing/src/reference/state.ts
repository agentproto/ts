/**
 * The reference implementation of the state port (`BillingStateStore`), in
 * memory, for a host whose state does not share a transaction with its
 * journal. The pair that enlists is `InMemoryTransactionalStore`.
 */
import type { AccessRecord, BillingStateStore, DeferredFact, PeriodRecord } from "../ports.js"

export class InMemoryBillingState implements BillingStateStore {
  private periods = new Map<string, PeriodRecord>()
  private access = new Map<string, AccessRecord>()
  private payments = new Map<string, string>()
  async putPeriod(p: PeriodRecord): Promise<void> {
    this.periods.set(p.id, { ...p, given: [...p.given], features: [...p.features] })
  }
  async getPeriod(id: string): Promise<PeriodRecord | null> {
    const p = this.periods.get(id)
    return p ? { ...p, given: [...p.given] } : null
  }
  async listPeriods(filter?: { accountId?: string; offerId?: string }): Promise<PeriodRecord[]> {
    return [...this.periods.values()]
      .filter(p => (!filter?.accountId || p.accountId === filter.accountId) && (!filter?.offerId || p.offerId === filter.offerId))
      .map(p => ({ ...p, given: [...p.given] }))
  }
  async putPayment(movement: string, accountId: string): Promise<void> {
    this.payments.set(movement, accountId)
  }
  async paymentAccount(movement: string): Promise<string | null> {
    return this.payments.get(movement) ?? null
  }
  async putAccess(a: AccessRecord): Promise<void> {
    this.access.set(a.id, { ...a })
  }
  async getAccess(id: string): Promise<AccessRecord | null> {
    return this.access.get(id) ?? null
  }
  async listAccess(accountId: string): Promise<AccessRecord[]> {
    return [...this.access.values()].filter(a => a.accountId === accountId)
  }
  private deferred = new Map<string, Map<string, DeferredFact>>()
  async deferFact(paymentMovement: string, fact: DeferredFact): Promise<void> {
    const kept = this.deferred.get(paymentMovement) ?? new Map<string, DeferredFact>()
    kept.set(`${fact.type}:${fact.movement}:${fact.type === "dispute" ? fact.status : ""}`, { ...fact })
    this.deferred.set(paymentMovement, kept)
  }
  async takeDeferred(paymentMovement: string): Promise<DeferredFact[]> {
    const kept = [...(this.deferred.get(paymentMovement)?.values() ?? [])]
    this.deferred.delete(paymentMovement)
    return kept
  }
}
