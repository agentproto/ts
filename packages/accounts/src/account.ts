/**
 * The account fields the router and the daemon share, under neutral names.
 * All three are optional on a stored profile, so an existing profile file reads
 * unchanged; `normalizeAccountFields` gives them their defaults.
 */
import { z } from "zod"

/** What the account is paid with. */
export const COST_BASES = [
  "per_token",
  "prepaid_balance",
  "subscription",
  "customer_key",
] as const
export type CostBasis = (typeof COST_BASES)[number]

/** Where the account may be used: a user's machine, or a shared server. */
export const ACCOUNT_PLANES = ["local", "central"] as const
export type AccountPlane = (typeof ACCOUNT_PLANES)[number]

/** What the account may be used for. */
export const ACCOUNT_USES = ["code_agent", "product", "batch"] as const
export type AccountUse = (typeof ACCOUNT_USES)[number]

export const accountFieldsSchema = z.object({
  costBasis: z.enum(COST_BASES).optional(),
  plane: z.enum(ACCOUNT_PLANES).optional(),
  uses: z.array(z.enum(ACCOUNT_USES)).min(1).optional(),
})
export type AccountFields = z.infer<typeof accountFieldsSchema>

export interface NormalizedAccountFields {
  costBasis: CostBasis
  plane: AccountPlane
  uses: readonly AccountUse[]
}

/**
 * Defaults: `per_token`, `central`, `[product, batch]`. A subscription account defaults to
 * `local` and `[code_agent]`: it is never central, and never a product's account, without
 * the owner saying so (and a central subscription is refused anyway).
 */
export function normalizeAccountFields(f: AccountFields = {}): NormalizedAccountFields {
  const costBasis = f.costBasis ?? "per_token"
  const sub = costBasis === "subscription"
  return {
    costBasis,
    plane: f.plane ?? (sub ? "local" : "central"),
    uses: f.uses ?? (sub ? ["code_agent"] : ["product", "batch"]),
  }
}

/**
 * Load-time rules for an account on a given process plane. Returns the problems found
 * (empty = valid).
 *  - a subscription account is `local`, without exception;
 *  - an account whose plane is not the process plane is not usable here.
 */
export function accountProblems(
  f: AccountFields | undefined,
  processPlane: AccountPlane
): string[] {
  const n = normalizeAccountFields(f)
  const out: string[] = []
  if (n.costBasis === "subscription" && n.plane !== "local")
    out.push("a subscription account is local only")
  if (n.plane !== processPlane)
    out.push(`account plane is ${n.plane}, the process plane is ${processPlane}`)
  return out
}

/** Whether an account may serve this use on this plane (a hard refusal otherwise). */
export function accountAllows(
  f: AccountFields | undefined,
  use: AccountUse,
  processPlane: AccountPlane
): boolean {
  const n = normalizeAccountFields(f)
  return (
    accountProblems(f, processPlane).length === 0 && n.uses.includes(use)
  )
}
