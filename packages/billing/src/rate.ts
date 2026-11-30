/** Rule 26: the entry rate of a fiat is computed from the anchor and `fx`, never written. */
import type { BillingDefinition } from "./types.js"
import { normalizeCurrency, normalizeRef } from "./model.js"
import { canonical, decimalOfNumber, mul } from "./decimal.js"

/**
 * Credits per major unit of `currency` (exact product, read once as a float), or
 * null when it is neither the anchor currency nor in `fx`. An `fx` value that is
 * not a positive finite number throws: it is never masked.
 */
export function entryRatio(def: Pick<BillingDefinition, "anchor" | "fx">, currency: string): number | null {
  const code = normalizeCurrency(normalizeRef(currency))
  const cpu = decimalOfNumber(def.anchor.creditsPerUnit)
  if (cpu === null || cpu.int <= 0n) throw new Error(`anchor.creditsPerUnit '${def.anchor.creditsPerUnit}' is not a positive finite number`)
  if (code === normalizeCurrency(def.anchor.currency)) return Number(canonical(cpu))
  const fx = Object.entries(def.fx ?? {}).find(([k]) => normalizeCurrency(k) === code)?.[1]
  if (fx === undefined) return null
  const rate = typeof fx === "number" ? decimalOfNumber(fx) : null
  if (rate === null || rate.int <= 0n) throw new Error(`fx.${code} '${String(fx)}' is not a positive finite number`)
  return Number(canonical(mul(cpu, rate)))
}
