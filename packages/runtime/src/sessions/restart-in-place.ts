/**
 * In-place restart eligibility and the concurrent-restart guard. Extracted
 * from `session-restart-core.ts` (runtime freeze) so the core file keeps its
 * line budget; the public surface is re-exported there.
 */
import { canResume, isProviderBoxSession, isResumable, type SessionDescriptor, type SessionsRegistry } from "./contract.js"
import { staysStopped } from "../automation/session-retirement.js"
import { isLiveSession } from "../orchestration/lineage-handover.js"
import type { RestartOverrides } from "../lifecycle/restart-core.js"
import { SessionRestartError } from "../lifecycle/restart-errors.js"

const restarting = new WeakMap<SessionsRegistry, Set<string>>()

export function liveRestartAfterHostGrantCheck(registry: SessionsRegistry, previous: SessionDescriptor): SessionDescriptor | undefined {
  if (previous.hostGrantFingerprint) {
    throw new SessionRestartError("unsupported_strategy", "Start a new session through the linked host to apply its current permissions.", { status: 403 })
  }
  return liveRestart(registry, previous.id)
}

/** In-place eligibility: an ENDED row, no override axes, not a deliberate
 *  end unless an explicit operator action, and the registry's resume gates. */
export function restartInPlaceEligible(
  desc: SessionDescriptor,
  opts: { overrides?: RestartOverrides; allowDeliberateEnd?: boolean } = {},
): boolean {
  const hasOverrides = Object.keys(opts.overrides ?? {}).length > 0
  const ended = desc.status !== "running" && desc.status !== "starting"
  return (
    ended &&
    !hasOverrides &&
    (opts.allowDeliberateEnd === true || !staysStopped(desc)) &&
    // A provider-box row's cwd is an in-box path: a local resume would spawn
    // the adapter on the host and fail. The caller falls through to the
    // new-id path, whose sandbox gate re-attaches or boots the box.
    !isProviderBoxSession(desc) &&
    isResumable(desc) &&
    canResume(desc)
  )
}

/** A live successor already resumed from `id` (same conversation, fresh id). */
export function liveRestart(registry: SessionsRegistry, id: string): SessionDescriptor | undefined {
  // Partial test registries omit `list`; there is no successor to reuse then.
  if (typeof registry.list !== "function") return undefined
  const rows = registry.list({ includeArchived: true })
  const ancestors = new Set([id])
  const children = new Map<string, SessionDescriptor[]>()
  for (const row of rows) {
    if (!row.resumedFrom) continue
    const group = children.get(row.resumedFrom) ?? []
    group.push(row)
    children.set(row.resumedFrom, group)
  }
  for (const parent of ancestors) {
    for (const child of children.get(parent) ?? []) {
      if (ancestors.has(child.id)) continue
      if (isLiveSession(child)) return child
      ancestors.add(child.id)
    }
  }
  return undefined
}

/** Reserve `id` for one restart; throws while another is in flight. */
export function reserveRestart(registry: SessionsRegistry, id: string): () => void {
  const pending = restarting.get(registry) ?? new Set<string>()
  if (pending.has(id)) throw new Error(`Restart already in progress for ${id}`)
  restarting.set(registry, pending)
  pending.add(id)
  return () => pending.delete(id)
}

export function restartInProgress(registry: SessionsRegistry, id: string): boolean {
  return restarting.get(registry)?.has(id) === true
}

/** Try an in-place revival via the registry's `triggerResume`; undefined when
 *  ineligible or the resume did not take (caller falls back to new-id). */
export async function tryRestartInPlace(
  registry: SessionsRegistry,
  desc: SessionDescriptor,
  opts: { overrides?: RestartOverrides; allowDeliberateEnd?: boolean; renewCostCap?: boolean } = {},
): Promise<SessionDescriptor | undefined> {
  if (!restartInPlaceEligible(desc, opts) || restartInProgress(registry, desc.id) || liveRestart(registry, desc.id)) return undefined
  let resumed = false
  try {
    resumed = await registry.triggerResume(desc.id, { force: opts.allowDeliberateEnd === true, renewCostCap: opts.renewCostCap === true })
  } catch {
    resumed = false
  }
  if (!resumed) return undefined
  const live = registry.get(desc.id)
  // `triggerResume` answers "is a binding present", also true for the stale
  // binding `kill()` leaves behind. Require the row to be running again.
  if (!live || (live.status !== "running" && live.status !== "starting")) return undefined
  return live
}
