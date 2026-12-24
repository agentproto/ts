import type { SessionDescriptor, SessionsRegistry } from "../sessions/contract.js"
import { isLiveSession } from "../orchestration/lineage-handover.js"

/**
 * A restarted child whose recorded parent is dead and has a DECLARED live
 * successor (the `succeededBy` chain only, never the ancestor fallback) is
 * re-parented to that successor, so the tree heals instead of re-attaching
 * the fresh row to a dead row nobody can drive through.
 */
export function healRestartParent(
  registry: Pick<SessionsRegistry, "get">,
  prev: SessionDescriptor,
): SessionDescriptor {
  const parentId = prev.parentSessionId
  if (!parentId) return prev
  const parent = registry.get(parentId)
  if (!parent || isLiveSession(parent)) return prev
  const seen = new Set<string>([parentId])
  let cursor: SessionDescriptor | undefined = parent
  while (cursor?.succeededBy && !seen.has(cursor.succeededBy)) {
    seen.add(cursor.succeededBy)
    cursor = registry.get(cursor.succeededBy)
    if (cursor && isLiveSession(cursor)) {
      return { ...prev, parentSessionId: cursor.id }
    }
  }
  return prev
}
