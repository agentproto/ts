/**
 * @agentproto/billing: AIP-74 reference implementation.
 *
 * Spec: https://agentproto.sh/docs/aip-74 (a draft; the schema is not frozen).
 *
 *   BILLING.md -> `parseBillingManifest` -> `defineBillingManifest` -> handle
 *   rail event -> `SettlementProvider.verifyWebhook` -> `handleRailFact` -> AIP-49 journal
 *   start-up   -> `assertRailEnv`, `assertRailCapabilities`
 */

export const SPEC_NAME = "billing/v1" as const
export const SPEC_VERSION = "0.4.0" as const

export { defineBillingManifest, manifestProblems, normalizeManifest, deriveManifest } from "./define-billing-manifest.js"
export type { BillingHandle, BillingDerived, DerivedConversion, DefineBillingManifestOptions } from "./define-billing-manifest.js"
export { billingFrontmatterSchema, type BillingFrontmatter } from "./schema.js"
export type { BillingDefinition, Offer, Grant, Conversion } from "./types.js"
export { entryRatio } from "./rate.js"
export { convertMinor, addDuration, addMonthsUtc, normalizeCurrency, normalizeRef, canonicalAssetRef, hasFiatForm, fiatDeclaration, fiatDecimals } from "./model.js"

export type { CauseEvent, PeriodRecord, PeriodStatus, AccessRecord, BillingStateStore, BillingDeps, DeferredFact, FrozenQuote, QuoteSource, AccountLimit, AccountLimitEntry, AppendAccountLimit, BillingOverdraftStore } from "./ports.js"
// The commit guard every StoragePort implementation runs before it writes (from @agentproto/wallet).
export { assertCommitGuard, CommitGuardError, type CommitGuardCode } from "@agentproto/wallet"
export { assertAccountLimit, assertAppendAccountLimit, normalizeLimitAsset, isFiatFormAsset, limitWriteAsset, FiatAssetLimitError, InvalidLimitAssetError } from "./ports.js"
export type {
  SettlementProvider,
  SettlementCapabilities,
  PaymentFact,
  RefundFact,
  RefundReversedFact,
  DisputeFact,
  RenewalFailedFact,
  SubscriptionEndedFact,
  RailFact,
  WebhookRequest,
  CheckoutRequest,
  CheckoutOutcome,
  CheckoutPayer,
  PortalRequest,
  CatalogSyncReport,
  CatalogDegradation,
} from "./settlement.js"
export { defaultRailEnv } from "./settlement.js"
export { assertRailCapabilities, railCapabilityProblems, railsOfOffer } from "./capabilities.js"
export { assertReturnUrl } from "./return-url.js"

export { debtLotId, resolveLimit, spendCapacity, accountLimit, planCompensation, COMPENSATION_ORIGIN } from "./overdraft.js"
export type { LimitInputs, OverdraftLimit } from "./overdraft.js"
export { OVERDRAFT_UNLIMITED } from "./schema.js"
export { applyPayment, planPayment, checkPayment, accountIdFor, bonusPercent, traceOf, listOwed } from "./payment.js"
export type { PaymentOutcome, CheckResult, OwedEntry } from "./payment.js"
export { applyRefund, applyRefundReversal, applyDispute, planReclaim, takenBackMinor } from "./reclaim.js"
export type { Minted } from "./reclaim.js"
export { includeDrops, dueDrops, runDueIncludes, failRenewal, endSubscription, sweepGrace, closePeriod, reopenPeriod, activeFeatures, periodIsOpen } from "./periods.js"
export { applyGrant, grantKey, periodKey, eligible as grantEligible } from "./grants.js"
export type { GrantContext, AmountStrategy } from "./grants.js"
export { resolvePayer, resolvePayerWith, canPay } from "./payer.js"
export type { AccountNode, AccountDirectory, PayerResolution, PayerStrategy } from "./payer.js"
export { applyTransfer } from "./transfers.js"
export type { TransferRequest, TransferResult } from "./transfers.js"
export { handleRailFact, handleWebhook, webhookStatus } from "./webhook.js"
export type { FactOutcome, SubscriptionFactOutcome } from "./webhook.js"
export { railEnvNames, missingRailEnv, assertRailEnv, railMode, assertKeyMatchesMode } from "./rails.js"
export type { RailEnvNames, RailMode } from "./rails.js"
export { BILLING_CATALOG, makeBillingRegistry, toBillingHandle } from "./registry.js"
export type { BillingProviderInfo, BillingRegistry, BillingRegistryOptions, CreateProvider, CreateProviderContext } from "./registry.js"
export { offerToProduct } from "./product.js"
