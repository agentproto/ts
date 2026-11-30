/**
 * Ports of the payment path. The journal itself is the AIP-49 `StoragePort`
 * and `ClockPort`; this file adds only what is NOT money: the state of a paid
 * subscription period and of a one-time access.
 */
import type { WalletEvent } from "@agentproto/wallet"
import type { ClockPort, StoragePort } from "@agentproto/wallet/ports"
import type { BillingHandle } from "./define-billing-manifest.js"
import type { DisputeFact, RefundFact, RefundReversedFact } from "./settlement.js"

/**
 * A journal event with the optional AIP-49 amendment fields. `cause` is the
 * identity of the money movement that made the event happen (AIP-74 rules 2
 * and 5); `origin` is the provenance of minted value. A storage adapter that
 * drops them breaks `traceOf`: see README, wallet gaps.
 */
export type CauseEvent = WalletEvent & { cause?: string; origin?: string }

export type PeriodStatus = "active" | "past_due" | "closed"

/** One paid subscription period, keyed by the movement of the payment that paid it. */
export interface PeriodRecord {
  id: string
  accountId: string
  offerId: string
  startAt: number
  endAt: number
  interval: "week" | "month" | "year"
  /** Includes are given monthly inside a yearly period, once per period otherwise (rule 16). */
  graceMs: number
  status: PeriodStatus
  /** Indexes of the include drops already given. */
  given: number[]
  /** Boolean features the period opens. */
  features: string[]
  /** A free trial period (offer `subscription.trial`): one window, includes given once at its start. */
  trial?: boolean
  graceEndsAt?: number
  closedAt?: number
  closedReason?: "refunded" | "disputed" | "grace_expired" | "no_grace" | "renewed" | "canceled" | "unpaid"
}

/** A one-time purchase that opens boolean features. */
export interface AccessRecord {
  id: string
  accountId: string
  features: string[]
  revokedAt?: number
}

/**
 * The state that is not money: paid subscription periods and one-time access.
 *
 * **One transaction with the journal (STORE-CONC).** A state store that shares
 * the storage's database MUST enlist: a write made while a
 * `StoragePort.withAccount` unit is running joins that unit's transaction, so
 * periods, the payment-to-account link and deferred facts land WITH the journal
 * or not at all. A host wires the two over one transaction (the reference pair
 * is `InMemoryTransactionalStore` in the testing kit); a store that cannot
 * enlist keeps the older replay-repairs semantics and accepts the window
 * between the journal commit and the state write.
 */
export interface BillingStateStore {
  /** Insert or replace by `id`. */
  putPeriod(p: PeriodRecord): Promise<void>
  getPeriod(id: string): Promise<PeriodRecord | null>
  listPeriods(filter?: { accountId?: string; offerId?: string }): Promise<PeriodRecord[]>
  /** Which account a payment movement landed on, so a refund or a dispute (which name only the movement) find it. */
  putPayment(movement: string, accountId: string): Promise<void>
  paymentAccount(movement: string): Promise<string | null>
  putAccess(a: AccessRecord): Promise<void>
  getAccess(id: string): Promise<AccessRecord | null>
  listAccess(accountId: string): Promise<AccessRecord[]>
  /**
   * Optional. Keep a refund, a refund reversal or a dispute that names a
   * payment the store does not know yet (webhooks out of order). Idempotent by
   * the fact's identity: the same fact twice is kept once.
   */
  deferFact?(paymentMovement: string, fact: DeferredFact): Promise<void>
  /** Optional. Remove and return the facts kept for a payment, in any order. */
  takeDeferred?(paymentMovement: string): Promise<DeferredFact[]>
  /**
   * Optional, as a pair. Keep a checkout quote, durably, BEFORE the rail is
   * called, and read it back by id at confirmation, after any restart. A quote
   * is immutable: `putQuote` of an id already kept changes nothing. A store
   * without the pair cannot confirm a quoted payment: the fact is refused and
   * its money is owed (rule 4), never converted at the current rate.
   */
  putQuote?(q: CheckoutQuote): Promise<void>
  getQuote?(id: string): Promise<CheckoutQuote | null>
}

/**
 * The server-side terms of one prepaid checkout, frozen when it is opened. The
 * confirming payment is converted with `ratio`, never with the rate of the day.
 */
export interface CheckoutQuote {
  /** Opaque, unguessable. Carried to the rail with the checkout and back in the verified fact. */
  readonly id: string
  readonly rail: string
  readonly offerId: string
  readonly accountId: string
  readonly conversionId: string
  /** Fiat currency of the price (upper case). */
  readonly currency: string
  /** Price in minor units, or the buyer amount asked for. */
  readonly amountMinor: number
  /** Effective ratio: destination major units per source major unit, as derived when the quote was made. */
  readonly ratio: number
  /** Source and destination asset identities, with their decimals. */
  readonly fromAsset: string
  readonly toAsset: string
  readonly fromDecimals: number
  readonly toDecimals: number
  readonly createdAt: number
  /** The rail's own reference of the checkout, once the rail answered. */
  readonly railRef?: string
}

/** A fact that names a payment: what `deferFact` keeps. */
export type DeferredFact = RefundFact | RefundReversedFact | DisputeFact

export interface BillingDeps {
  manifest: BillingHandle
  storage: StoragePort
  clock: ClockPort
  state: BillingStateStore
}
