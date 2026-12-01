/**
 * StoragePort — the journal substrate, injected by the host.
 *
 * The kit is pure: it computes events + lot deltas but never persists them. The
 * host implements append + projection over its own persistence, calls
 * `assertCommitGuard` before every write, and proves the whole port with the
 * storage contract cases of `@agentproto/billing/contract-tests`. `commit` MUST
 * be atomic AND serialized per account: the lattice spend is lot-precise
 * (several lots at once), so a lock-free single-balance guard is not enough. Read-compute-write as a whole runs inside `withAccount`: one
 * unit per account, held across processes, so an engine's in-process queue is an
 * optimization, never the guarantee.
 */

import type { AssetRef } from "../asset.js"
import type { Lot, WalletEvent } from "../fold.js"

export interface StoragePort {
  /** Full journal for an account, in occurrence order. */
  loadEvents(accountId: string): Promise<WalletEvent[]>

  /** Current lot projection for an account (maintained-in-tx by the adapter). */
  loadLots(accountId: string): Promise<Lot[]>

  /**
   * Targeted lookup (amendment A-LOOKUP): every event an idempotency key has
   * already written on an account — the events whose `correlationId` is that
   * key, in occurrence order. The answer MUST be exactly what a full read of
   * the journal filtered by `correlationId` would give: this is the journal's
   * own record for one key, never a projection and never a window (AIP-74
   * rule 57 — a window may never bound a read of the journal; this lookup is
   * its exact opposite, bounded by a key instead of by time). The answer is
   * empty when the key has written nothing. Inside a `withAccount` unit of the
   * same account it joins the unit: the unit's staged writes are visible to
   * it, like every other read of the unit's account. A store answers from an
   * index on (account, correlationId) or an equivalent targeted path; an
   * index-less store filters the journal, same answer at its own cost.
   */
  loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]>

  /**
   * Append events and apply their lot deltas for one account, atomically and
   * serialized against concurrent commits on the SAME account. Throws if the
   * resulting projection would break the storage guard, and then writes
   * nothing. Four clauses:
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
   *
   * - **A repay never crosses zero and never touches a whole lot
   *   (STORE-REPAY-GUARD).** A `repay` event is refused unless the lot it
   *   names carries a negative or `null` floor, and unless the lot's
   *   `remaining` after the event would be at most 0: a `repay` raises a
   *   remaining back towards zero, it never mints and never subsidises a
   *   whole lot.
   *
   * Inside a `withAccount` unit of the same account this enlists in the unit:
   * the events are staged and land when the unit ends; a commit for ANOTHER
   * account inside a unit is refused. Outside any unit it serializes against
   * every unit and every commit on the same account.
   */
  commit(accountId: string, events: readonly WalletEvent[]): Promise<void>

  /**
   * Optional (amendment A-ATOMIC): append the events of SEVERAL accounts in
   * one atomic step — every account's events land together, or none does.
   * MUST be serialized against a per-account `commit` AND against every
   * `withAccount` unit on every account it touches: the per-account
   * serialization is one and the same (the account row, or the journal
   * version), so a multi-account commit cannot land inside a running unit's
   * read-compute-write window on any account it names, and a unit cannot
   * read stale state a `commitAcross` is about to change. It throws on the
   * same conditions as `commit`. A transfer between two accounts is then one
   * operation: no reader can observe the value gone from one journal and
   * not yet in the other. A store without it keeps the per-account
   * `commit`: the two legs of a transfer are two ordered commits, finished
   * by a replay.
   */
  commitAcross?(entries: ReadonlyArray<{ accountId: string; events: readonly WalletEvent[] }>): Promise<void>

  /**
   * Spendable balance for an asset on an account (Σ remaining − reserved over
   * live lots). The single accessor all readers route through (P6).
   */
  spendableBalance(accountId: string, asset: AssetRef): Promise<number>

  /**
   * ONE UNIT PER ACCOUNT: read, compute and write for a single account in one
   * unit of work, serialized against every other unit, every bare `commit`
   * and every `commitAcross` that names the account, on the SAME account —
   * across every connection and every process that shares the store. This is
   * the guarantee the engine leans on: its in-process queue is an
   * optimization that stops at the process boundary, while this unit holds
   * wherever the store lives. The serialization it shares with `commit` and
   * `commitAcross` is one and the same per-account serialization, which is
   * what keeps the two amendments from contradicting each other: nothing can
   * write an account's journal inside a running unit's read-compute-write
   * window, whatever the shape of the write.
   *
   * The body runs inside the unit; the unit's result is the body's result.
   * Contract, all clauses MUST hold:
   *
   * - **The body is pure to the outside world and safe to re-run.** It reads
   *   and writes through this port (and through a state store shared with the
   *   storage); it must do no other side effect, because an adapter MAY run it
   *   again after losing a race (see the version mechanism below).
   * - **Reads and writes through this port join the unit.** A journal read of
   *   the unit's account sees the unit's own staged writes; a journal write of
   *   the unit's account lands when the unit ends. A read or write for another
   *   account inside the unit is refused.
   * - **All or nothing.** When the body ends normally, its writes land
   *   together; when it throws, NOTHING it wrote lands — journal, or the state
   *   writes that enlisted in the unit — and the account is free for the next
   *   unit. A crash between the journal and the state is then not a state a
   *   host can observe: the payment is applied whole by the replay, or not at
   *   all.
   * - **State writes enlist.** The host's state store, when it shares the
   *   storage's transaction (a host wires them over one store), MUST write
   *   into the transaction of the running unit, so subscription periods, the
   *   payment-to-account link and deferred facts commit with the journal or
   *   not at all. A host whose state store cannot enlist keeps the older
   *   replay-repairs semantics, and accepts the window between the two.
   * - **Re-entrant on the same account and connection.** A `withAccount` for
   *   the same account inside a running unit joins it; for another account it
   *   is refused.
   * - **The mechanism is the adapter's, the serialization is not.** Hold the
   *   account for the whole unit (a row lock held inside one transaction,
   *   for a store that has rows), or read the journal's version at
   *   unit start, hold no lock, and re-run the body when the version moved at
   *   flush. Either way two units on one account never interleave, and one
   *   unit never writes on a stale read.
   */
  withAccount<T>(accountId: string, unit: () => Promise<T>): Promise<T>
}
