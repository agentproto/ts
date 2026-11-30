/** E5: reading a frozen quote. Pure helpers; the engine stores nothing. */
import { canonical, parseDecimalString, type Decimal } from "./decimal.js"
import type { BillingHandle } from "./define-billing-manifest.js"
import { normalizeCurrency } from "./model.js"
import type { FrozenQuote, QuoteSource } from "./ports.js"
import type { PaymentFact } from "./settlement.js"

/**
 * The rate the fact converts at, or null when the quote is ignored: another
 * movement, currency or manifest version, an invalid rate, or an instant at or
 * after `expiresAt`. A bad quote never refuses a payment: the current rates apply.
 */
export function usableQuoteRate(manifest: BillingHandle, fact: PaymentFact, quote: FrozenQuote | null | undefined, nowMs: number): Decimal | null {
  if (!quote || typeof quote !== "object") return null
  if (quote.movement !== fact.movement) return null
  if (typeof quote.currency !== "string" || normalizeCurrency(quote.currency) !== normalizeCurrency(fact.currency)) return null
  // fx[anchor] is 1 by rule 26 and is never written: a quote for the anchor currency cannot move it.
  if (normalizeCurrency(quote.currency) === normalizeCurrency(manifest.anchor.currency)) return null
  if (quote.manifestVersion !== manifest.version) return null
  if (typeof quote.expiresAt !== "number" || !Number.isFinite(quote.expiresAt) || !(nowMs < quote.expiresAt)) return null
  const rate = parseDecimalString(quote.rate)
  if (rate === null || rate.int <= 0n) return null
  return parseDecimalString(canonical(rate))
}

/** Thrown by `readQuote` when `get` throws, rejects or exceeds `timeoutMs`: the answer is unknown. */
export class QuoteUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`quote_unavailable: ${(cause as Error)?.message ?? String(cause)}`)
  }
}

/** Call `quotes.get` once, bounded by `timeoutMs`. Any failure is `QuoteUnavailableError`. */
export async function readQuote(quotes: QuoteSource, movement: string): Promise<FrozenQuote | null | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const pending = Promise.resolve().then(() => quotes.get(movement))
    if (typeof quotes.timeoutMs !== "number" || !(quotes.timeoutMs >= 0)) return await pending
    const limit = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error(`get exceeded ${quotes.timeoutMs} ms`)), quotes.timeoutMs)
    })
    pending.catch(() => undefined)
    return await Promise.race([pending, limit])
  } catch (e) {
    throw new QuoteUnavailableError(e)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
