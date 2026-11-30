import type { Lot, WalletEvent } from "../fold.js"
import { fold, floorOf, spendableBalance } from "../fold.js"
import type { StoragePort } from "../ports/storage.port.js"

/**
 * Minimal in-memory StoragePort — folds the journal on every read and enforces
 * the commit contract on write: never below the lot's floor, a null floor
 * disables the guard, a mint on an existing lot is refused. Mirrors what the
 * Postgres adapter must enforce, serialized per account.
 */
export class InMemoryStorage implements StoragePort {
  private journals = new Map<string, WalletEvent[]>()
  constructor(private readonly now: number) {}

  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    return [...(this.journals.get(accountId) ?? [])]
  }
  async loadLots(accountId: string): Promise<Lot[]> {
    return fold(this.journals.get(accountId) ?? [], this.now)
  }
  async commit(accountId: string, events: readonly WalletEvent[]): Promise<void> {
    const have = this.journals.get(accountId) ?? []

    // STORE-MINT-ONCE: a lot is created once. A mint/convert_in whose lotId the
    // journal already created would silently replace the lot in the fold.
    const lotIds = new Set(
      have.filter(e => e.kind === "mint" || e.kind === "convert_in").map(e => e.lotId),
    )
    for (const e of events) {
      if (e.kind !== "mint" && e.kind !== "convert_in") continue
      if (lotIds.has(e.lotId)) throw new Error(`lot ${e.lotId} already exists`)
      lotIds.add(e.lotId)
    }

    const next = [...have, ...events]
    // The storage guard: never below the floor. `floorOf` collapses the three
    // cases — absent → 0, a number → itself, null → −∞ (guard disabled).
    for (const lot of fold(next, this.now)) {
      if (lot.remaining - lot.reserved < floorOf(lot.floor)) {
        throw new Error(`overdraw on lot ${lot.id}`)
      }
    }
    this.journals.set(accountId, next)
  }
  async spendableBalance(accountId: string, asset: string): Promise<number> {
    return spendableBalance(fold(this.journals.get(accountId) ?? [], this.now), asset, this.now)
  }
}
