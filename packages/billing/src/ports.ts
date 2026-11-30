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
}

/** A fact that names a payment: what `deferFact` keeps. */
export type DeferredFact = RefundFact | RefundReversedFact | DisputeFact

/**
 * E5: a rate frozen when a payment was opened. The core does not store it: the
 * host keeps it beside the journal and gives it back through `QuoteSource`.
 */
export interface FrozenQuote {
  /** The payment movement (rule 2) it was written under. */
  movement: string
  currency: string
  /** Anchor units per local unit, an exact decimal string (E4, E7). */
  rate: string
  /** The `version` of the manifest in force when the quote was written. */
  manifestVersion: string
  /** Epoch ms. A fact strictly before it converts at `rate`. */
  expiresAt: number
}

/** E5: the host's registry of quotes. `get` may be sync or async; nothing means no quote. */
export interface QuoteSource {
  // `get` is awaited INSIDE the account's unit (`StoragePort.withAccount`), so a slow registry holds that
  // account's lock. The host MUST bound it: set `timeoutMs` (absent, NaN or negative: no limit; 0: immediate),
  // or keep `get` local and fast. Reading before the unit is not done: a replay and the incomplete-then-complete
  // fact (rule 43) must read the quote at the instant of the fact that writes.
  get(movement: string): FrozenQuote | null | undefined | Promise<FrozenQuote | null | undefined>
  /** How long the engine waits for `get`. Absent: the engine sets no limit. */
  timeoutMs?: number
}

export interface BillingDeps {
  manifest: BillingHandle
  storage: StoragePort
  clock: ClockPort
  state: BillingStateStore
  /** Optional. Without it a payment converts at the rate in force at the confirmation. */
  quotes?: QuoteSource
}

/**
 * An account limit (AIP-74 O8). `0` is prepaid, a positive integer is the bound in the asset's
 * smallest unit (AIP-49 A-UNIT), and the word `"unlimited"` is the one way to write no bound.
 * Never `null` (the absent value of YAML and JSON, which would turn an empty entry into unbounded
 * debt) and never a large number standing for it. `undefined` is not a limit but the absence of one:
 * the account tier has no value and the resolution walks down to the next tier.
 */
export type AccountLimit = number | "unlimited"

/** A history entry: a limit, or (`limit` absent) the removal of the account tier. */
export interface AccountLimitEntry {
  accountId: string
  asset: string
  /** 1-based, gap-free per (account, asset). The highest seq is the current state. */
  seq: number
  /** Absent when the entry removes the account tier (the current limit is then `undefined`). */
  limit?: AccountLimit
  setAt: number
  setBy: string
  reason?: string
}

interface AccountLimitChange {
  /** When (ms epoch, a safe integer). */
  setAt: number
  /** Who or what changed it (AIP-74 O8: who, what, when). Required: a limit change without an author is refused. */
  setBy: string
  reason?: string
}

/** Set the account tier to a limit, or (`remove: true`) drop the tier so the walk continues below it. Never both. */
export type AppendAccountLimit =
  | (AccountLimitChange & { limit: AccountLimit; remove?: never })
  | (AccountLimitChange & { remove: true; limit?: never })

/**
 * R8 minimal contract (AIP-74 O7/O8/O11/O12). History is append only: a change
 * adds an entry, nothing is replaced or erased. `appendAccountLimit` takes the
 * same per-account lock/version as `StoragePort.withAccount`, so a limit change
 * never interleaves with a unit that reads the limit to size a spend: inside a
 * unit it joins the unit, outside it serializes against every unit on the account.
 *
 * A store that is transactional (a database, `InMemoryTransactionalStore`)
 * and bound to a running unit MUST refuse an entry for another account than
 * the unit's (A-UNIT clause 2). `MemoryOverdraftStore` is not transactional:
 * it has no unit and the clause does not apply to it.
 */
export interface BillingOverdraftStore {
  /**
   * Current limit: an integer (0 prepaid), `"unlimited"`, or `undefined` when no entry or the tier was removed
   * (the next tier applies). On a fiat asset (rule 22 form) it answers `undefined` and does not throw: a fiat
   * asset provably has no history, so a spend-path check that asks for the limit of the primary asset gets the
   * absent tier (hence prepaid) instead of an error.
   */
  getAccountLimit(accountId: string, asset: string): Promise<AccountLimit | undefined>
  /**
   * Append one line (a value, `"unlimited"`, or `remove: true`). On a fiat asset (AIP-74 O8, rule 22 form) it
   * refuses every line with a `FiatAssetLimitError` and writes nothing.
   */
  appendAccountLimit(accountId: string, asset: string, entry: AppendAccountLimit): Promise<AccountLimitEntry>
  /** Every entry of the account for the asset, oldest first. On a fiat asset it answers `[]` and does not throw (see `getAccountLimit`). */
  listAccountLimitHistory(accountId: string, asset: string): Promise<AccountLimitEntry[]>
}

/** A ref that does not survive the normalisation of rule 22: the store refuses it and writes nothing. */
export class InvalidLimitAssetError extends RangeError {
  readonly code = "INVALID_LIMIT_ASSET"
  constructor(readonly asset: string) {
    super(`Invalid asset ref: ${JSON.stringify(asset)} (AIP-74 rule 22: after the lower-case aip://49/ prefix is removed and ASCII upper-cased, it must match ^[A-Z0-9][A-Z0-9_]{1,79}$)`)
    this.name = "InvalidLimitAssetError"
  }
}

const ASSET_FORM = /^[A-Z0-9][A-Z0-9_]{1,79}$/

/**
 * The asset of a limit, normalised by rule 22 of AIP-74, in this order. (1) The prefix `aip://49/` is removed;
 * it is recognised in lower case only, so `AIP://49/USD` and any other scheme fail the pattern below.
 * (2) The rest is upper-cased, ASCII only: `a-z` becomes `A-Z` and nothing else changes (no Unicode case
 * mapping: `ı`, `ſ`, `ß` and `ﬁ` stay and fail the pattern). (3) The whole result must match
 * `^[A-Z0-9][A-Z0-9_]{1,79}$`, a full match; any other ref (empty, one character, a leading `_`, a `:`, `/`
 * or `-`, a space) throws `InvalidLimitAssetError`. EVERY ref is normalised, not only currency codes:
 * case never tells two assets apart, so `app_credits`, `APP_CREDITS` and `aip://49/app_credits` are one
 * asset and one history. Every store applies it before keying, inserting or selecting, reads included.
 *
 * Rule 22 then calls an asset FIAT when the normalised ref is exactly three letters A-Z, whatever its
 * declaration: `gem`, `GEM` and `aip://49/gem` are all `GEM`, of fiat form, and a non-fiat asset of three
 * letters does not exist (a credit takes the `<ORIGIN>_<SYMBOL>` form: `APP_CREDITS`, `XP`, `G3M`, `3M`).
 * The stores refuse a limit on a fiat form (`limitWriteAsset`).
 */
export function normalizeLimitAsset(asset: string): string {
  const bare = asset.startsWith("aip://49/") ? asset.slice("aip://49/".length) : asset
  const upper = bare.replace(/[a-z]/g, c => String.fromCharCode(c.charCodeAt(0) - 32))
  if (!ASSET_FORM.test(upper)) throw new InvalidLimitAssetError(asset)
  return upper
}

/**
 * A normalised asset (see `normalizeLimitAsset`) is of FIAT form when it is exactly three letters A-Z
 * (AIP-74 rule 22): a test of form, no ISO 4217 list is read, so `XXX` and unlisted codes are fiat too.
 */
export function isFiatFormAsset(normalizedAsset: string): boolean {
  return /^[A-Z]{3}$/.test(normalizedAsset)
}

/** An account limit line (a value, `unlimited` or a removal) on a fiat asset: refused, nothing is written (AIP-74 O8). */
export class FiatAssetLimitError extends Error {
  readonly code = "FIAT_ASSET_LIMIT"
  constructor(readonly asset: string) {
    super(`No account limit on a fiat asset: ${asset} (AIP-74 O8: a fiat asset has no overdraft)`)
    this.name = "FiatAssetLimitError"
  }
}

/**
 * The asset a limit WRITE names: normalised, then refused with a `FiatAssetLimitError` when it has the fiat form.
 * Reads do not use it: see `BillingOverdraftStore`.
 */
export function limitWriteAsset(asset: string): string {
  const normalized = normalizeLimitAsset(asset)
  if (isFiatFormAsset(normalized)) throw new FiatAssetLimitError(normalized)
  return normalized
}

/** Shared by every implementation: a limit is a non-negative safe integer or the word `"unlimited"`. */
export function assertAccountLimit(limit: unknown): asserts limit is AccountLimit {
  if (limit === "unlimited") return
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError(`Invalid account limit: ${String(limit)} (expected a non-negative safe integer or "unlimited")`)
  }
}

/** Shared by every implementation: the limit, the time (a safe integer) and the author. */
export function assertAppendAccountLimit(entry: AppendAccountLimit): void {
  const hasLimit = "limit" in entry && entry.limit !== undefined
  if (entry.remove !== undefined && entry.remove !== true) {
    throw new RangeError("Invalid account limit change: `remove` is only ever `true` (omit it to set a limit)")
  }
  if (entry.remove === true) {
    if (hasLimit) throw new RangeError("Invalid account limit change: `remove` and `limit` are exclusive")
  } else if (!hasLimit) {
    throw new RangeError("Invalid account limit change: give a `limit`, or `remove: true` to drop the tier")
  } else {
    assertAccountLimit(entry.limit)
  }
  if (!Number.isSafeInteger(entry.setAt)) {
    throw new RangeError(`Invalid setAt: ${String(entry.setAt)} (expected a safe integer, ms epoch)`)
  }
  if (typeof entry.setBy !== "string" || entry.setBy.trim() === "") {
    throw new RangeError("Invalid setBy: an account limit change needs an author")
  }
}
