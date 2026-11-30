/**
 * Durable checkout quote (S5d). A prepaid checkout freezes its conversion
 * terms server-side BEFORE the rail is called; the confirming payment is then
 * converted with that quote, never with the rate of the day, even after a
 * restart. The quote id is the only thing the rail carries.
 */
import { randomUUID } from "node:crypto"
import type { BillingDeps, CheckoutQuote } from "./ports.js"
import type { CheckoutOutcome, CheckoutRequest, PaymentFact, SettlementProvider } from "./settlement.js"
import type { BillingHandle } from "./define-billing-manifest.js"
import { normalizeCurrency } from "./model.js"

/** Why a quote cannot stand for a fact, or null when it does. Pure. */
export function quoteMismatch(manifest: BillingHandle, fact: PaymentFact, accountId: string, quote: CheckoutQuote): string | null {
  const offer = manifest.derived.offers.get(fact.offerId)
  if (quote.offerId !== fact.offerId) return `quote '${quote.id}' is for offer '${quote.offerId}', not '${fact.offerId}'`
  if (quote.rail !== fact.rail) return `quote '${quote.id}' is for rail '${quote.rail}', not '${fact.rail}'`
  if (quote.accountId !== accountId) return `quote '${quote.id}' is for another account`
  if (normalizeCurrency(quote.currency) !== normalizeCurrency(fact.currency)) return `quote '${quote.id}' is in ${quote.currency}, the payment in ${fact.currency}`
  if (offer?.convert !== quote.conversionId) return `quote '${quote.id}' is for conversion '${quote.conversionId}', not '${offer?.convert}'`
  const c = manifest.derived.conversions.get(quote.conversionId)
  if (!c || c.from !== quote.fromAsset || c.to !== quote.toAsset) return `quote '${quote.id}' names assets the manifest no longer declares`
  if (!Number.isFinite(quote.ratio) || quote.ratio <= 0) return `quote '${quote.id}' has no valid ratio`
  return null
}

/**
 * Open a checkout of a prepaid-pool offer with a durable quote: the quote is
 * stored first, then the rail is called with its id, then the rail's own
 * reference is attached. An offer that is not prepaid has nothing to freeze
 * and is passed through without a quote.
 */
export async function openQuotedCheckout(
  deps: BillingDeps,
  provider: SettlementProvider,
  req: CheckoutRequest,
): Promise<{ outcome: CheckoutOutcome; quoteId?: string }> {
  if (!provider.createCheckout) throw new Error(`rail '${provider.id}' has no checkout`)
  const offer = deps.manifest.derived.offers.get(req.offerId)
  if (!offer || offer.price.model !== "prepaid-pool") return { outcome: await provider.createCheckout(req) }
  if (!deps.state.putQuote) throw new Error("this state store cannot keep a checkout quote (putQuote)")
  const c = offer.convert ? deps.manifest.derived.conversions.get(offer.convert) : undefined
  if (!c) throw new Error(`offer '${offer.id}': unknown conversion '${offer.convert}'`)
  const currency = normalizeCurrency(typeof offer.price.currency === "string" ? offer.price.currency : "")
  const amountMinor = offer.price.amountMinor === "buyer" ? req.amountMinor : offer.price.amountMinor
  if (typeof amountMinor !== "number" || !Number.isInteger(amountMinor) || amountMinor <= 0) throw new Error("checkout: a prepaid quote needs a positive integer amount")
  const quote: CheckoutQuote = {
    id: `q_${randomUUID()}`,
    rail: provider.id,
    offerId: offer.id,
    accountId: req.accountId,
    conversionId: c.id,
    currency,
    amountMinor,
    ratio: c.ratio,
    fromAsset: c.from,
    toAsset: c.to,
    fromDecimals: c.fromDecimals,
    toDecimals: c.toDecimals,
    createdAt: deps.clock.now().getTime(),
  }
  await deps.state.putQuote(quote)
  const outcome = await provider.createCheckout({ ...req, quoteId: quote.id })
  return { outcome, quoteId: quote.id }
}
