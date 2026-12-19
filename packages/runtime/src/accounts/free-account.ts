/**
 * Pick another configured FREE account for a migrated free-preset session.
 *
 * A free-tier cap is keyed on the account × model pair as well as on the
 * egress IP, and a fresh box does not guarantee a fresh IP: when a free
 * preset's turn hits its cap and `turnRetry.action: "migrate"` replaces the
 * box, the replacement should bill a different free account when one is
 * configured. Candidates, in order: the next enabled member of the session's
 * account slot, then the first `turnRetry.fallback` access overlay naming a
 * different account. A paid model keeps its current account.
 */

import type { SessionDescriptor } from "../sessions/types.js"
import { isZeroCostModel } from "../model-list-store.js"
import { isSlotRef, loadAccountSlots, slotMembers, type AccountSlots, type ResolvedProfileRef } from "./slots.js"

export interface FreeAccountDeps {
  /** Slot resolution, as the turn-retry controller has it (config-backed by
   *  default, injectable in tests). */
  resolveSlot(ref: string, deps?: { model?: string }): Promise<ResolvedProfileRef>
  loadAccountSlots?: (() => Promise<AccountSlots>) | undefined
  getAuthProfile?: ((id: string) => Promise<{ disabled?: boolean } | undefined>) | undefined
}

export async function nextFreeAccount(
  desc: SessionDescriptor,
  deps: FreeAccountDeps,
): Promise<string | undefined> {
  if (!isZeroCostModel(desc.model)) return undefined
  const current = desc.accessProfile?.profileRef
  const eligible = async (ref: string | undefined): Promise<string | undefined> => {
    if (ref === undefined || ref === current) return undefined
    let real = ref
    if (isSlotRef(ref)) {
      try {
        real = (await deps.resolveSlot(ref, desc.model !== undefined ? { model: desc.model } : {})).profileRef
      } catch {
        return undefined
      }
      if (real === current) return undefined
    }
    if (deps.getAuthProfile) {
      const profile = await deps.getAuthProfile(real)
      if (!profile || profile.disabled) return undefined
    }
    return real
  }
  if (desc.accessSlot !== undefined) {
    try {
      const slots = await (deps.loadAccountSlots ?? (() => loadAccountSlots()))()
      const target = slots[desc.accessSlot]
      for (const member of target !== undefined ? slotMembers(target) : []) {
        const next = await eligible(member)
        if (next) return next
      }
    } catch {
      // A broken slot map must not block the migration.
    }
  }
  for (const overlay of desc.turnRetry?.fallback ?? []) {
    const next = await eligible(overlay.access?.profileRef)
    if (next) return next
  }
  return undefined
}
