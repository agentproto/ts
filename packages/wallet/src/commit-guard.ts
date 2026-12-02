/**
 * The commit guard: what every `StoragePort.commit` (and every leg of a
 * `commitAcross`, and the flush of a `withAccount` unit) MUST refuse, as one
 * pure function a storage implementation calls before it writes.
 *
 *     assertCommitGuard(journalSoFar, eventsToWrite, clock.nowMs())
 *
 * `have` is the account's journal as the write's own transaction reads it
 * (committed events, plus the unit's staged ones when the write enlists in a
 * running unit); `events` is the write, in order. It throws a
 * `CommitGuardError` and the caller writes nothing. The clauses, in the order
 * they are checked:
 *
 * 1. `duplicate_event`: an event id writes once, against the journal and
 *    inside the write itself.
 * 2. `lot_exists`: a lot is created once (STORE-MINT-ONCE): a `mint` or a
 *    `convert_in` on a lot id the journal already has is refused.
 * 3. `repay`: the repay guard (`assertRepayGuard`): a repay raises a short
 *    lot towards zero, never past it, never on a lot whose floor is not short.
 * 4. `overdraw` and `negative_hold`: after EACH event, in order, no lot holds
 *    `remaining - reserved` under its floor and no lot holds a negative
 *    `reserved`. Each event is judged, not the net of the write: a burn on a
 *    held lot before its release is refused even though the release would
 *    bring the net back, which is what row constraints checked on every
 *    update give a store that keeps a lot projection.
 *
 * A store that also enforces these in its own persistence (unique keys,
 * constraints) keeps the function as the readable first line; the two must
 * agree, and the storage contract cases of `@agentproto/billing` check that
 * they do.
 */
import { assertRepayGuard, fold, floorOf, type WalletEvent } from "./fold.js"

/** Which clause of the commit guard refused the write. */
export type CommitGuardCode = "duplicate_event" | "lot_exists" | "repay" | "overdraw" | "negative_hold"

/** The refusal of the commit guard. `code` names the clause; nothing was written. */
export class CommitGuardError extends Error {
  readonly code: CommitGuardCode
  /** The event that broke the clause, when one event did. */
  readonly eventId?: string
  /** The lot the clause is about, when it is about a lot. */
  readonly lotId?: string
  constructor(code: CommitGuardCode, message: string, at: { eventId?: string; lotId?: string } = {}) {
    super(message)
    this.name = "CommitGuardError"
    this.code = code
    if (at.eventId !== undefined) this.eventId = at.eventId
    if (at.lotId !== undefined) this.lotId = at.lotId
  }
}

const createsLot = (e: WalletEvent): boolean => e.kind === "mint" || e.kind === "convert_in"

/**
 * Refuse a write the journal must not take. Pure: reads its arguments only,
 * throws a `CommitGuardError` naming the broken clause, returns nothing when
 * the write may land.
 */
export function assertCommitGuard(have: readonly WalletEvent[], events: readonly WalletEvent[], nowMs: number): void {
  const ids = new Set(have.map(e => e.id))
  for (const e of events) {
    if (ids.has(e.id)) throw new CommitGuardError("duplicate_event", `duplicate event id ${e.id}`, { eventId: e.id })
    ids.add(e.id)
  }
  const lotIds = new Set(have.filter(createsLot).map(e => e.lotId))
  for (const e of events) {
    if (!createsLot(e)) continue
    if (lotIds.has(e.lotId)) throw new CommitGuardError("lot_exists", `lot ${e.lotId} already exists`, { eventId: e.id, lotId: e.lotId })
    lotIds.add(e.lotId)
  }
  try {
    assertRepayGuard(have, events, nowMs)
  } catch (err) {
    throw new CommitGuardError("repay", (err as Error).message)
  }
  // Each event in order: the journal after it must hold every lot within its
  // bounds. Only the touched lot can move, so only it is checked per event;
  // the lots the write never touches are checked once on the write's result.
  const journal = [...have]
  for (const e of events) {
    journal.push(e)
    const lot = fold(journal, nowMs).find(l => l.id === e.lotId)
    if (lot) assertLotBounds(lot, e.id)
  }
  if (events.length === 0) return
  for (const lot of fold(journal, nowMs)) assertLotBounds(lot)
}

function assertLotBounds(lot: { id: string; remaining: number; reserved: number; floor?: number | null }, eventId?: string): void {
  const at = eventId === undefined ? { lotId: lot.id } : { eventId, lotId: lot.id }
  if (lot.remaining - lot.reserved < floorOf(lot.floor)) throw new CommitGuardError("overdraw", `overdraw on lot ${lot.id}`, at)
  if (lot.reserved < 0) throw new CommitGuardError("negative_hold", `negative hold on lot ${lot.id}`, at)
}
