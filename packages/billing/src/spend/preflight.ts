/**
 * `preflight`: the check BEFORE a metered call. It prices the event, finds who
 * pays for its category, and asks whether that payer can cover the amount. It
 * writes nothing: a refusal here costs nothing, an acceptance reserves nothing
 * (that is `hold`, and a hold is the only thing that makes an acceptance stick).
 *
 * Two things are per category and come from the usage config, not from the call
 * site: WHO pays (`payer`: `inherit` or a strategy name) and HOW the balance is
 * read (`preflight`: `none`, `balance` or `spendable`; absent follows
 * `defaults.preflight`, then the manifest's `payer.affordability`). A voice call
 * and a text turn can differ in both.
 *
 * It fails closed: an event with no price, an unresolvable payer or a payer who
 * is short answers `ok: false`; it never answers "free" by accident.
 */
import type { ClockPort, StoragePort } from "@agentproto/wallet/ports"
import type { BillingHandle } from "../define-billing-manifest.js"
import { canPay, resolvePayerWith, type AccountDirectory, type PayerStrategy } from "../payer.js"
import type { Pricer } from "./price.js"
import { UnpricedUsageError, type PreflightMode, type UsageCategory, type UsageEvent } from "./types.js"

export interface PreflightDeps {
  manifest: BillingHandle
  storage: StoragePort
  clock: ClockPort
  pricer: Pricer
  directory: AccountDirectory
  /** Vendor payer strategies the host registered (`x-<vendor>:<name>`). */
  strategies?: Readonly<Record<string, PayerStrategy>>
}

export interface PreflightOptions {
  /** Check this amount (minor units) instead of the priced one: a hold wants the worst case, not the average. */
  minor?: number
}

export type PreflightResult =
  | { ok: true; payerId: string; payerPath: string[]; categoryId: string; minor: number; check: PreflightMode }
  | {
      ok: false
      reason: "unpriced" | "no_payer" | "invalid_amount" | "cannot_pay"
      categoryId?: string
      payerId?: string
      minor?: number
      check?: PreflightMode
      detail?: string
    }

export interface PreflightEngine {
  preflight(event: UsageEvent, opts?: PreflightOptions): Promise<PreflightResult>
}

/** The check mode of a category: its own, then `defaults.preflight`, then the manifest's affordability, then `balance`. */
export function preflightModeOf(manifest: Pick<BillingHandle, "payer">, pricer: Pick<Pricer, "usage">, category: UsageCategory): PreflightMode {
  return category.preflight ?? pricer.usage.defaults?.preflight ?? manifest.payer.affordability ?? "balance"
}

/** The payer strategy of a category: its own, or the manifest's when absent or `inherit`. */
export function payerStrategyOf(manifest: Pick<BillingHandle, "payer">, category: UsageCategory): string {
  return category.payer === undefined || category.payer === "inherit" ? manifest.payer.strategy : category.payer
}

export function createPreflight(deps: PreflightDeps): PreflightEngine {
  if (!deps?.pricer) throw new Error("createPreflight: a pricer is required")
  return {
    async preflight(event, opts = {}) {
      const category = deps.pricer.categoryOf(event)
      let priced: { minor: number; categoryId: string }
      try {
        priced = deps.pricer.price(event)
      } catch (e) {
        if (e instanceof UnpricedUsageError) return { ok: false, reason: "unpriced", ...(category ? { categoryId: category.id } : {}), detail: e.message }
        throw e
      }
      const minor = opts.minor ?? priced.minor
      if (!Number.isInteger(minor) || minor < 0) return { ok: false, reason: "invalid_amount", categoryId: priced.categoryId, minor, detail: "the amount to check must be a non-negative integer of minor units" }
      // `price` found a category, so `category` is set.
      const cat = category as UsageCategory
      const check = preflightModeOf(deps.manifest, deps.pricer, cat)
      const payer = await resolvePayerWith(deps.manifest, deps.directory, event.accountId, payerStrategyOf(deps.manifest, cat), deps.strategies)
      if (!payer.ok) return { ok: false, reason: "no_payer", categoryId: cat.id, minor, check, detail: payer.error }
      if (check !== "none" && !(await canPay(deps.manifest, deps.storage, payer.payerId, minor, deps.clock.nowMs(), check))) {
        return { ok: false, reason: "cannot_pay", categoryId: cat.id, payerId: payer.payerId, minor, check, detail: `payer '${payer.payerId}' cannot cover ${minor} minor units (${check})` }
      }
      return { ok: true, payerId: payer.payerId, payerPath: payer.path, categoryId: cat.id, minor, check }
    },
  }
}
