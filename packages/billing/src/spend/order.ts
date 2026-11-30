/**
 * The ONE draw order of the spend engines and of the check before the call:
 * owned lots first, overdraft lots last, then soonest expiry, then oldest.
 *
 * An overdraft lot (a lot with a negative floor, e.g. the debt lot of a
 * postpaid account) is a liability the host mints on purpose: it is drawn only
 * once every owned lot of the asset is drained, so a possible debt never
 * displaces real credits. `debit` burns in this order, `holds` reserves in
 * this order, and `canPay` (the affordability check `preflight` runs before
 * the call) counts the payer's lots in the same order — one function shared by
 * the check and the draws, not a copy per engine.
 *
 * Unlike the wallet's own spend planner (`compareForSpend`), there is no
 * restricted-first tier here: the spend engines narrow lots through the host's
 * `lotFilter`, and restriction policy is the host's to apply there.
 */
import { floorOf, type Lot } from "@agentproto/wallet"

/** True for an overdraft lot (a short position: a negative floor, `null` being the unbounded one). Drawn last. */
export function isOverdraftLot(lot: Lot): boolean {
  return floorOf(lot.floor) < 0
}

/** The draw order: owned lots first, overdraft lots last, then soonest expiry, then oldest. */
export function drawOrder(a: Lot, b: Lot): number {
  const oa = isOverdraftLot(a) ? 1 : 0
  const ob = isOverdraftLot(b) ? 1 : 0
  if (oa !== ob) return oa - ob
  const ea = a.expiresAt ?? Number.POSITIVE_INFINITY
  const eb = b.expiresAt ?? Number.POSITIVE_INFINITY
  return ea - eb || a.createdAt - b.createdAt
}

/** What a draw can take from the lot now: 0 once expired or exhausted, never below the floor. */
export function availableOn(lot: Lot, now: number): number {
  if (lot.status === "exhausted") return 0
  if (lot.expiresAt !== undefined && lot.expiresAt <= now) return 0
  return Math.max(0, lot.remaining - lot.reserved - floorOf(lot.floor))
}

/** What the lot counts as owned now, holds included (the `balance` check before the call). A lot already drawn past its floor (a state the journal refuses to write) counts as 0, never as a negative holding. */
export function ownedOn(lot: Lot, now: number): number {
  if (lot.expiresAt !== undefined && lot.expiresAt <= now) return 0
  return Math.max(0, lot.remaining - floorOf(lot.floor))
}
