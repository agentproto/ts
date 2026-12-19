/**
 * Pick another configured FREE account for a migrated free-preset session.
 *
 * A free-tier cap is keyed on the account × model pair as well as on the
 * egress IP, and a fresh box does not guarantee a fresh IP: when a free
 * preset's turn hits its cap and `turnRetry.action: "migrate"` replaces the
 * box, the replacement should bill a different free account when one is
 * configured. Candidates, in order: the next eligible member of the session's
 * account slot, then the first `turnRetry.fallback` access overlay naming a
 * different account. A paid model keeps its current account.
 *
 * Eligibility is the SAME predicate slot resolution applies, for every
 * candidate and not only for `slot:` refs: the profile exists, is enabled,
 * allows the model about to run, and is not `exhausted` in the account-health
 * file. A candidate that fails any of those is skipped, never handed to the
 * spawn to fail there.
 */

import { getAuthProfile as defaultGetAuthProfile, type AuthProfile } from "@agentproto/auth"
import type { SessionDescriptor } from "../sessions/types.js"
import { isZeroCostModel } from "../model-list-store.js"
import { createAccountHealthStore } from "./health.js"
import { profileAllowsModelId } from "./profile-model-allowlist.js"
import { isSlotRef, loadAccountSlots, slotMembers, type AccountSlots, type ResolvedProfileRef } from "./slots.js"
import { isAccountClosed, type AccountHealthStore } from "@agentproto/accounts"

export interface FreeAccountDeps {
  /** Slot resolution, as the turn-retry controller has it (config-backed by
   *  default, injectable in tests). */
  resolveSlot(ref: string, deps?: { model?: string }): Promise<ResolvedProfileRef>
  loadAccountSlots?: (() => Promise<AccountSlots>) | undefined
  getAuthProfile?: ((id: string) => Promise<Pick<AuthProfile, "disabled" | "models"> | undefined>) | undefined
  /** Account health. Default: `~/.agentproto/account-health.json`. */
  accountHealth?: Pick<AccountHealthStore, "get"> | undefined
  /** The model the replacement will actually run (`opts.model ?? prev.model`):
   *  a `model` override decides both whether this is a free preset and which
   *  accounts the slot may use. */
  model?: string | undefined
}

/** The account a migration should bill, and the slot it came from (when the
 *  caller may record it, so a later migration can still iterate the slot). */
export interface FreeAccountChoice {
  profileRef: string
  slot?: string
}

export async function nextFreeAccount(
  desc: SessionDescriptor,
  deps: FreeAccountDeps,
): Promise<FreeAccountChoice | undefined> {
  const model = deps.model ?? desc.model
  if (!isZeroCostModel(model)) return undefined
  const current = desc.accessProfile?.profileRef
  const getProfile = deps.getAuthProfile ?? defaultGetAuthProfile
  const health = deps.accountHealth ?? createAccountHealthStore()
  const eligible = async (ref: string | undefined, slot: string | undefined): Promise<FreeAccountChoice | undefined> => {
    if (ref === undefined) return undefined
    let real = ref
    let realSlot = slot
    if (isSlotRef(ref)) {
      try {
        const resolved = await deps.resolveSlot(ref, model !== undefined ? { model } : {})
        real = resolved.profileRef
        realSlot = resolved.slot ?? slot
      } catch {
        return undefined
      }
    }
    if (real === current) return undefined
    const profile = await getProfile(real)
    if (!profile || profile.disabled) return undefined
    if (model !== undefined && !profileAllowsModelId(profile, model)) return undefined
    try {
      if (isAccountClosed(await health.get(real))) return undefined
    } catch {
      // A broken health file must not block the migration.
    }
    return { profileRef: real, ...(realSlot !== undefined ? { slot: realSlot } : {}) }
  }
  if (desc.accessSlot !== undefined) {
    const slotName = desc.accessSlot
    try {
      const slots = await (deps.loadAccountSlots ?? (() => loadAccountSlots()))()
      const target = slots[slotName]
      for (const member of target !== undefined ? slotMembers(target) : []) {
        const next = await eligible(member, slotName)
        if (next) return next
      }
    } catch {
      // A broken slot map must not block the migration.
    }
  }
  for (const overlay of desc.turnRetry?.fallback ?? []) {
    const next = await eligible(overlay.access?.profileRef, undefined)
    if (next) return next
  }
  return undefined
}
