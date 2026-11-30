/**
 * StoragePort — the journal substrate, injected by the host.
 *
 * The kit is pure: it computes events + lot deltas but never persists them. The
 * host (a Postgres adapter in production, an in-memory one for tests) implements
 * append + projection. `commit` MUST be atomic AND serialized per account — the
 * lattice spend is lot-precise (multi-row), so a lock-free single-column guard
 * is not enough; lock the account row while picking lots + applying deltas.
 */

import type { AssetRef } from "../asset.js"
import type { Lot, WalletEvent } from "../fold.js"

export interface StoragePort {
  /** Full journal for an account, in occurrence order. */
  loadEvents(accountId: string): Promise<WalletEvent[]>

  /** Current lot projection for an account (maintained-in-tx by the adapter). */
  loadLots(accountId: string): Promise<Lot[]>

  /**
   * Append events and apply their lot deltas for one account, atomically and
   * serialized against concurrent commits on the SAME account. Throws if the
   * resulting projection would break the storage guard, and then writes
   * nothing. Three clauses:
   *
   * - **Never below the floor.** A commit that would drive any lot's
   *   `remaining − reserved` below that lot's floor is refused (an absent
   *   floor is 0: a normal lot cannot go short). Position and capacity are two
   *   numbers and MUST NOT be conflated: the position (`remaining − reserved`,
   *   what the principal holds) may be negative on a short lot, while the
   *   capacity (`remaining − reserved − floor`, what a further draw or hold
   *   may still claim) is never negative and bounds the reserve — a hold that
   *   does not fit the capacity is refused, never silently absorbed.
   * - **A null floor disables the guard for that lot.** `floor: null` removes
   *   the lower bound, so the storage guard holds nothing for the lot: a host
   *   that mints unbounded short lots has no bound left but its own logic.
   * - **A lot is created once (STORE-MINT-ONCE).** A `mint` / `convert_in`
   *   event whose `lotId` already exists in the projection is refused: the fold
   *   would silently replace the lot, rewriting history. Nothing in the kit
   *   re-creates a lot, so a kit-driven path never trips this.
   */
  commit(accountId: string, events: readonly WalletEvent[]): Promise<void>

  /**
   * Optional (amendment A-ATOMIC): append the events of SEVERAL accounts in
   * one atomic step — every account's events land together, or none does.
   * MUST be serialized against a per-account `commit` on every account it
   * touches, and throws on the same conditions as `commit`. A transfer
   * between two accounts is then one operation: no reader can observe the
   * value gone from one journal and not yet in the other. A store without it
   * keeps the per-account `commit`: the two legs of a transfer are two
   * ordered commits, finished by a replay.
   */
  commitAcross?(entries: ReadonlyArray<{ accountId: string; events: readonly WalletEvent[] }>): Promise<void>

  /**
   * Spendable balance for an asset on an account (Σ remaining − reserved over
   * live lots). The single accessor all readers route through (P6).
   */
  spendableBalance(accountId: string, asset: AssetRef): Promise<number>
}
