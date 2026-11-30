/**
 * The overdraft of AIP-74 (§Overdraft and the repay verb): the limit of an
 * account (O8, O11, O12) and the compensation that extinguishes a debt at the
 * next entry of credits (O3). Pure functions over a manifest and a journal;
 * the spend side that opens the debt lot (O4) is not here.
 */
import { fold, type Lot, type WalletEvent } from "@agentproto/wallet"
import type { BillingHandle } from "./define-billing-manifest.js"
import { normalizeRef } from "./model.js"
import { periodIsOpen } from "./periods.js"
import type { BillingOverdraftStore, BillingStateStore, CauseEvent } from "./ports.js"
import { OVERDRAFT_UNLIMITED } from "./schema.js"

/** O4: the one debt lot of an account and an asset has a fixed id, so a replay writes the same lot. */
export const debtLotId = (accountId: string, asset: string): string => `debt:${normalizeRef(asset)}:${accountId}`

/** The origin the compensation events carry, so a report counts them neither as a purchase nor as usage (O3). */
export const COMPENSATION_ORIGIN = "compensation"

/** The resolved limit of an account for an asset: an amount in minor units (0 is prepaid) or the word `unlimited` (O1, O8). */
export type OverdraftLimit = number | typeof OVERDRAFT_UNLIMITED

/** A limit is a bound, `unlimited` is no bound: the smallest wins, an integer beats `unlimited`. */
const smaller = (a: OverdraftLimit, b: OverdraftLimit): OverdraftLimit => (a === OVERDRAFT_UNLIMITED ? b : b === OVERDRAFT_UNLIMITED ? a : Math.min(a, b))

export interface LimitInputs {
  /** The account's own limit, kept by the host (O8, first tier). `undefined`: none was ever set. */
  account?: OverdraftLimit | undefined
  /** Offers whose period is open on the account (rule 17): the open offers that carry a value take part, the smallest wins. */
  openOfferIds?: readonly string[]
  /** O12: a dispute is open on the account, the limit counts as 0, `unlimited` included. */
  disputeOpen?: boolean
}

/**
 * O8: the first value present walking down: the account, then the offers with
 * an open period (only those that carry a value for the asset; the smallest
 * wins, an integer beats `unlimited`), then the application block. A tier with
 * no value passes to the next; a 0 is a value and masks an `unlimited` below
 * it; an account `unlimited` beats a bounded offer (the account tier comes
 * first). Absent at every tier the limit is 0, prepaid, even when `overdraft`
 * names the asset: no limit is unbounded by omission. `unlimited` exists only
 * when written. "An integer beats `unlimited`" holds INSIDE the offer tier; across tiers it is
 * the first value walking down, so an open offer written `unlimited` overrides a bounded
 * application tier (and an account `unlimited` overrides a bounded offer): intended, the
 * lower tier is only a default.
 */
export function resolveLimit(manifest: BillingHandle, asset: string, inputs: LimitInputs = {}): OverdraftLimit {
  if (inputs.disputeOpen) return 0
  if (inputs.account !== undefined) return inputs.account
  const a = normalizeRef(asset)
  let offerLimit: OverdraftLimit | undefined
  for (const id of inputs.openOfferIds ?? []) {
    const v = manifest.derived.offers.get(id)?.overdraft?.limits[a]
    if (v !== undefined) offerLimit = offerLimit === undefined ? v : smaller(offerLimit, v)
  }
  if (offerLimit !== undefined) return offerLimit
  return manifest.overdraft?.limits[a] ?? 0
}

/**
 * The limit of an account for an asset: the account tier from `BillingOverdraftStore` (the port's `null` is the
 * `unlimited` state of the history, mapped to the word here), the open periods from the state (rule 17, `periodIsOpen`).
 */
export async function accountLimit(
  deps: { manifest: BillingHandle; state: Pick<BillingStateStore, "listPeriods">; overdraft?: Pick<BillingOverdraftStore, "getAccountLimit"> },
  accountId: string,
  asset: string,
  now: number,
  opts: { disputeOpen?: boolean } = {},
): Promise<OverdraftLimit> {
  const stored = deps.overdraft ? await deps.overdraft.getAccountLimit(accountId, normalizeRef(asset)) : undefined
  const account: OverdraftLimit | undefined = stored === null ? OVERDRAFT_UNLIMITED : stored
  const periods = await deps.state.listPeriods({ accountId })
  const open = periods.filter(p => p.startAt <= now && periodIsOpen(p, now)).map(p => p.offerId)
  return resolveLimit(deps.manifest, asset, { account, openOfferIds: open, ...(opts.disputeOpen ? { disputeOpen: true } : {}) })
}

/**
 * O1: the capacity of a spend, `max(0, owned + limit - debt - committed)`, where `owned` is the sum of
 * `max(0, remaining - reserved - floor)` over the owned lots the spend may draw (the debt lot is never in
 * it) and `unlimited` leaves the capacity unbounded. A pure function: reading the lots and
 * sizing a spend with it is the spend side's work.
 */
export function spendCapacity(i: { owned: number; limit: OverdraftLimit; debt?: number; committed?: number }): number {
  if (i.limit === OVERDRAFT_UNLIMITED) return Infinity
  return Math.max(0, i.owned + i.limit - (i.debt ?? 0) - (i.committed ?? 0))
}

/**
 * O3. The events that extinguish the debt of the account after `landed` was
 * written: for each asset that `landed` brings owned credits in, with a debt,
 * `k = min(debt, unreserved unrestricted owned credits)`, a `burn` of `k`
 * across the owned lots (expiring first) and a `repay` of `k` on the debt lot.
 * Restricted lots (a bonus) and the debt lot itself never compensate. The
 * events carry the cause of the entry that triggered them and their own
 * origin; they never create credits, change an expiry or touch a payment's link.
 */
export function planCompensation(
  journal: readonly WalletEvent[],
  landed: readonly CauseEvent[],
  cause: string,
  accountId: string,
  at: number,
): CauseEvent[] {
  const assets = new Set(landed.filter(e => (e.kind === "mint" || e.kind === "convert_in") && e.amount > 0).map(e => e.asset))
  if (assets.size === 0) return []
  const lots = fold([...journal, ...landed], at)
  const out: CauseEvent[] = []
  for (const asset of assets) {
    const debtId = debtLotId(accountId, asset)
    const debtLot = lots.find((l: Lot) => l.id === debtId)
    if (!debtLot || debtLot.remaining >= 0) continue
    let due = -debtLot.remaining
    const owned = lots
      .filter((l: Lot) => l.asset === asset && l.id !== debtId && (l.restriction?.length ?? 0) === 0 && (l.floor === undefined || l.floor === 0) && !(l.expiresAt !== undefined && l.expiresAt <= at))
      .map((l: Lot) => ({ lot: l, free: l.remaining - l.reserved }))
      .filter(x => x.free > 0)
      .sort((x, y) => (x.lot.expiresAt ?? Infinity) - (y.lot.expiresAt ?? Infinity) || x.lot.createdAt - y.lot.createdAt)
    let total = 0
    for (const { lot, free } of owned) {
      if (due <= 0) break
      const k = Math.min(due, free)
      out.push({
        id: `${cause}:comp:burn:${lot.id}`,
        accountId,
        kind: "burn",
        asset,
        partitionId: lot.partitionId,
        restriction: lot.restriction,
        amount: k,
        lotId: lot.id,
        correlationId: `${cause}:comp:${asset}`,
        occurredAt: at,
        cause,
        origin: COMPENSATION_ORIGIN,
      })
      due -= k
      total += k
    }
    if (total > 0) {
      out.push({
        id: `${cause}:comp:repay:${asset}`,
        accountId,
        kind: "repay",
        asset,
        partitionId: debtLot.partitionId,
        restriction: debtLot.restriction,
        amount: total,
        lotId: debtId,
        correlationId: `${cause}:comp:${asset}`,
        occurredAt: at,
        cause,
        origin: COMPENSATION_ORIGIN,
      })
    }
  }
  return out
}
