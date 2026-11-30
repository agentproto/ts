/**
 * Substrate — the event-sourced journal and its lot projection.
 *
 * The journal is the only source of truth. Lots and balances are a FOLD over
 * events, never a mutated cell. `fold(events)` replays the journal into the lot
 * projection; the reconciliation oracle asserts
 * `fold(events) == stored lots == balance` and stops the rollout on any drift.
 */

import type { AssetRef } from "./asset.js"
import type { PartitionId } from "./partition.js"
import type { Restriction } from "./restriction-lattice.js"
import { UNRESTRICTED } from "./restriction-lattice.js"
import { evaluatePolicy, type PartitionPolicy } from "./partition-policy.js"

/** Spend agency — the safety boundary (passive = cost of existing, active = chosen action). */
export type Intent = "passive" | "active"

/**
 * Journal verbs. `reserve`/`capture`/`release` are the hold two-phase commit;
 * `convert_out`+`convert_in` are the atomic, correlated inter-asset pair;
 * `repay` is the only verb that raises a lot's `remaining` (AIP-49 amendment
 * "the repay verb"): it settles a debt a short lot carries, it never mints.
 */
export type EventKind =
  | "mint"
  | "burn"
  | "reserve"
  | "capture"
  | "release"
  | "convert_in"
  | "convert_out"
  | "transfer"
  | "repay"

export interface WalletEvent {
  id: string
  accountId: string
  kind: EventKind
  asset: AssetRef
  partitionId: PartitionId
  restriction: Restriction
  /** Magnitude in the asset's minor units (sign is implied by `kind`). */
  amount: number
  /** Lot this event acts on (mint/convert_in create it; others draw on it). */
  lotId: string
  /** Links convert_out↔convert_in, reserve↔capture/release, settlement↔mint. */
  correlationId?: string
  /** External settlement proof when value crossed the boundary (Stripe pi, tx sig). */
  externalRef?: string
  /** Settlement network the value moved on, if any. */
  settlementNetwork?: string
  intent?: Intent
  /** Lot expiry (epoch ms) — carried on the mint/convert_in event. */
  expiresAt?: number
  /**
   * Lower bound for `remaining` on the lot this mint creates. Three cases:
   *   • absent (default) → 0: a normal lot, can't go short.
   *   • a negative number → a bounded short position (borrowing down to `floor`).
   *   • `null` → an UNBOUNDED short position (no lower bound).
   * The kit is asset-agnostic about it — what a short position *means* (e.g. a
   * postpaid overdraft settled monthly) is the host's decision, carried only in
   * the floor it mints.
   */
  floor?: number | null
  /** Peg value at grant time, for provenance. */
  pegAtGrant?: number
  occurredAt: number
}

export type LotStatus = "active" | "exhausted" | "expired"

export interface Lot {
  id: string
  accountId: string
  asset: AssetRef
  partitionId: PartitionId
  restriction: Restriction
  original: number
  remaining: number
  reserved: number
  expiresAt?: number
  /**
   * Lower bound for `remaining`. Absent ⇒ 0 (a normal lot); a negative number ⇒
   * a bounded short position; `null` ⇒ an unbounded short position. Read it
   * through `floorOf` to collapse the three cases to a number.
   */
  floor?: number | null
  pegAtGrant?: number
  sourceEventId: string
  status: LotStatus
  createdAt: number
}

/**
 * Collapse the three `floor` cases to the numeric lower bound `remaining` may
 * reach: absent → 0 (a normal lot), `null` → −∞ (an unbounded short position),
 * a number → itself (a bounded short position).
 */
export function floorOf(floor: number | null | undefined): number {
  if (floor === undefined) return 0
  if (floor === null) return -Infinity
  return floor
}

/**
 * STORE-REPAY-GUARD (AIP-49 storage port, clause 4), the one check every
 * reference storage runs on a commit: judged event by event over the journal
 * already held plus the events being written, a `repay` is refused unless its
 * lot exists with a negative or `null` floor and its `remaining` stays at most
 * 0 after the event. Throws; a store calls it before it writes anything.
 */
export function assertRepayGuard(have: readonly WalletEvent[], events: readonly WalletEvent[], now: number): void {
  if (!events.some(e => e.kind === "repay")) return
  const seen = [...have]
  for (const e of events) {
    if (e.kind === "repay") {
      const lot = fold(seen, now).find(l => l.id === e.lotId)
      if (!lot) throw new Error(`repay on unknown lot ${e.lotId}`)
      if (lot.floor === undefined || (lot.floor !== null && lot.floor >= 0)) throw new Error(`repay on lot ${lot.id}: its floor is not short`)
      if (lot.remaining + e.amount > 0) throw new Error(`repay on lot ${lot.id} would pass above 0`)
    }
    seen.push(e)
  }
}

function deriveStatus(lot: Lot, now: number): LotStatus {
  // A lot is exhausted once it reaches its floor (0 for a normal grant lot,
  // negative for a bounded short position, never for an unbounded one). A
  // partially-drawn short lot stays active.
  if (lot.remaining <= floorOf(lot.floor)) return "exhausted"
  if (lot.expiresAt !== undefined && lot.expiresAt <= now) return "expired"
  return "active"
}

/**
 * Replay the journal into the lot projection. Events MUST be in occurrence
 * order. `now` is used only to derive lot status (expired vs active); the
 * numeric remaining/reserved are pure folds of the deltas.
 */
export function fold(events: readonly WalletEvent[], now: number): Lot[] {
  const lots = new Map<string, Lot>()

  for (const e of events) {
    switch (e.kind) {
      case "mint":
      case "convert_in": {
        lots.set(e.lotId, {
          id: e.lotId,
          accountId: e.accountId,
          asset: e.asset,
          partitionId: e.partitionId,
          restriction: e.restriction ?? UNRESTRICTED,
          original: e.amount,
          remaining: e.amount,
          reserved: 0,
          expiresAt: e.expiresAt,
          floor: e.floor,
          pegAtGrant: e.pegAtGrant,
          sourceEventId: e.id,
          status: "active",
          createdAt: e.occurredAt,
        })
        break
      }
      case "burn":
      case "convert_out": {
        const lot = lots.get(e.lotId)
        if (lot) lot.remaining -= e.amount
        break
      }
      case "transfer": {
        // Within one account's fold, a transfer leg is a burn (out) on the
        // source lot. The matching inbound leg lands as a `mint` on the
        // destination account's journal (separate accountId).
        const lot = lots.get(e.lotId)
        if (lot) lot.remaining -= e.amount
        break
      }
      case "repay": {
        const lot = lots.get(e.lotId)
        if (lot) lot.remaining += e.amount
        break
      }
      case "reserve": {
        const lot = lots.get(e.lotId)
        if (lot) lot.reserved += e.amount
        break
      }
      case "capture": {
        // Settle a held portion: the reservation becomes a real burn.
        const lot = lots.get(e.lotId)
        if (lot) {
          lot.remaining -= e.amount
          lot.reserved -= e.amount
        }
        break
      }
      case "release": {
        const lot = lots.get(e.lotId)
        if (lot) lot.reserved -= e.amount
        break
      }
    }
  }

  const out: Lot[] = []
  for (const lot of lots.values()) {
    lot.status = deriveStatus(lot, now)
    out.push(lot)
  }
  return out
}

/**
 * Spendable balance for an asset = Σ(remaining − reserved) over non-expired
 * lots. Exhausted lots are NOT skipped: a normal exhausted lot contributes 0
 * (remaining 0), but a fully-drawn short lot carries a negative residual that is
 * a real liability and must stay in the sum.
 */
export function spendableBalance(
  lots: readonly Lot[],
  asset: AssetRef,
  now: number,
): number {
  let total = 0
  for (const lot of lots) {
    if (lot.asset !== asset) continue
    if (lot.expiresAt !== undefined && lot.expiresAt <= now) continue
    total += lot.remaining - lot.reserved
  }
  return total
}

/** Total balance across all assets (for the reconciliation oracle, per asset). */
export function balanceByAsset(lots: readonly Lot[], now: number): Map<AssetRef, number> {
  const m = new Map<AssetRef, number>()
  for (const lot of lots) {
    if (lot.expiresAt !== undefined && lot.expiresAt <= now) continue
    m.set(lot.asset, (m.get(lot.asset) ?? 0) + lot.remaining - lot.reserved)
  }
  return m
}

/** Resolves a lot's partition to its lifecycle policy (the catalog lookup). */
export type PolicyResolver = (
  partitionId: PartitionId,
) => PartitionPolicy | undefined

/**
 * Net spendable for one lot under its partition policy: the policy factor
 * (decay / vest / expire) applied to `remaining`, then `reserved` removed; 0 if
 * the policy makes the lot ineligible for `category` / `qualifiers` (a `qualify`
 * rule fails closed when its key is missing on a spend). `grantedAt` is the lot's
 * `createdAt` — the anchor for relative TimeSpecs.
 */
export function spendableLotUnderPolicy(
  lot: Lot,
  policy: PartitionPolicy,
  now: number,
  category?: string,
  qualifiers?: Readonly<Record<string, string>>,
): number {
  const ev = evaluatePolicy(policy, {
    now,
    grantedAt: lot.createdAt,
    remaining: lot.remaining,
    category,
    qualifiers,
  })
  if (!ev.eligible) return 0
  return Math.max(0, ev.spendable - lot.reserved)
}

/**
 * Policy-aware spendable balance. Each lot's value is folded through its
 * partition's policy (resolved from the catalog); lots whose partition has no
 * policy fall back to the legacy `expiresAt` path, so this is a drop-in superset
 * of `spendableBalance`.
 */
export function spendableBalanceUnderPolicy(
  lots: readonly Lot[],
  asset: AssetRef,
  now: number,
  resolve: PolicyResolver,
  category?: string,
  qualifiers?: Readonly<Record<string, string>>,
): number {
  let total = 0
  for (const lot of lots) {
    if (lot.asset !== asset) continue
    const policy = resolve(lot.partitionId)
    if (policy) {
      total += spendableLotUnderPolicy(lot, policy, now, category, qualifiers)
      continue
    }
    if (lot.expiresAt !== undefined && lot.expiresAt <= now) continue
    total += lot.remaining - lot.reserved
  }
  return total
}
