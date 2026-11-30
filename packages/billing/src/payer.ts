/**
 * Who pays (AIP-74 rules 19 and 20).
 *
 * `self`: the account that acts pays. `hierarchy/v1`: walk up while the parent
 * is funded `pool`; a parent funded `allocated_budget` stops the walk and its
 * direct child pays; a chain longer than `maxDepth`, a cycle or a missing
 * parent is an error. There is no cascade: when the payer cannot pay, nobody
 * else does.
 */
import type { StoragePort } from "@agentproto/wallet/ports"
import type { BillingHandle } from "./define-billing-manifest.js"
import { availableOn, drawOrder, ownedOn } from "./spend/order.js"

export interface AccountNode {
  id: string
  parentId: string | null
  /** How THIS account funds its children. */
  funding?: "pool" | "allocated_budget"
}

export interface AccountDirectory {
  get(id: string): Promise<AccountNode | null>
}

export type PayerResolution = { ok: true; payerId: string; path: string[] } | { ok: false; error: string }

/** Strategies a host registers for `x-<vendor>:<name>`. */
export type PayerStrategy = (accountId: string, directory: AccountDirectory) => Promise<PayerResolution>

export async function resolvePayer(
  manifest: BillingHandle,
  directory: AccountDirectory,
  accountId: string,
  strategies: Readonly<Record<string, PayerStrategy>> = {},
): Promise<PayerResolution> {
  return resolvePayerWith(manifest, directory, accountId, manifest.payer.strategy, strategies)
}

/**
 * Same walk as `resolvePayer` with a strategy named by the caller instead of the
 * manifest's `payer.strategy` (a usage category may name its own). The hierarchy
 * limits (`maxDepth`) still come from the manifest.
 */
export async function resolvePayerWith(
  manifest: BillingHandle,
  directory: AccountDirectory,
  accountId: string,
  strategy: string,
  strategies: Readonly<Record<string, PayerStrategy>> = {},
): Promise<PayerResolution> {
  const s = strategy
  if (s === "self") return { ok: true, payerId: accountId, path: [accountId] }
  if (s !== "hierarchy/v1") {
    const impl = strategies[s]
    if (!impl) return { ok: false, error: `payer strategy '${s}' is not registered` }
    return impl(accountId, directory)
  }
  const maxDepth = manifest.accounts.hierarchy.maxDepth
  const start = await directory.get(accountId)
  if (!start) return { ok: false, error: `unknown account '${accountId}'` }
  const path = [start.id]
  const seen = new Set(path)
  let node = start
  for (;;) {
    if (node.parentId === null) return { ok: true, payerId: node.id, path }
    const parent = await directory.get(node.parentId)
    if (!parent) return { ok: false, error: `corrupted chain: parent '${node.parentId}' of '${node.id}' does not exist` }
    if (seen.has(parent.id)) return { ok: false, error: `cycle at '${parent.id}'` }
    if (parent.funding === "allocated_budget") return { ok: true, payerId: node.id, path }
    node = parent
    seen.add(node.id)
    path.push(node.id)
    if (path.length - 1 > maxDepth) return { ok: false, error: `chain longer than maxDepth ${maxDepth}` }
  }
}

/**
 * Can `payerId` pay `amount` of the primary asset? `balance` counts what the
 * account owns, holds included; `spendable` removes what is reserved (a dispute
 * freeze, an open hold). A lot minted with a `floor` (a bounded short position,
 * `null` for an unbounded one) can be spent below zero down to that floor, the
 * same bound the journal enforces on commit, so its headroom counts too.
 *
 * The check runs through the one draw order (`spend/order.ts`): the lots are
 * walked owned first, the overdraft last, the order `debit` and `holds` draw
 * in. The sum is order-independent; the walk pins the shared order anyway, so
 * the affordability check and the draw it authorizes read the journal one way
 * and a per-lot policy layered on the walk sees the same order as the draw.
 *
 * The lots come from the store's projection (`loadLots`, maintained in the
 * transaction of every commit — AIP-74 rule 57), never from a replay of the
 * whole journal: the check before the call costs the projection's size, not
 * the journal's. On a store that bounds a large account with a recovery point,
 * the projection is the same read the fold would produce (fold equality).
 */
export async function canPay(
  manifest: BillingHandle,
  storage: StoragePort,
  payerId: string,
  amount: number,
  now: number,
  /** Overrides the manifest's `payer.affordability` for this call. */
  affordability?: "balance" | "spendable",
): Promise<boolean> {
  const lots = (await storage.loadLots(payerId))
    .filter(l => l.asset === manifest.primaryAsset)
    .sort(drawOrder)
  const mode = affordability ?? manifest.payer.affordability ?? "balance"
  const held = lots.reduce((s, l) => s + (mode === "spendable" ? availableOn(l, now) : ownedOn(l, now)), 0)
  return held >= amount
}
