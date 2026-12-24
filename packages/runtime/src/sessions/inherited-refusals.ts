/**
 * The explicit tool refusals a session inherits from the sessions that launched it.
 *
 * A session's own refusals are `toolDenyGrants` (its AGENT manifest). What it inherits is read at the call, along the same
 * `parentSessionId` chain the written rules use (`launcherIdsOf`): the refusals of every launcher still known, plus the copy
 * taken when the session was started (`inheritedToolDenyGrants`), which keeps applying when a launcher is gone. A chain that is
 * cut short keeps what is known; it never refuses on its own. Surface lists (`allowTools`, `denyTools`, a profile) are never inherited.
 */

import type { Grant } from "@agentproto/policy"
import { launcherIdsOf } from "../approvals/rules/explain.js"

export interface RefusalRow {
  toolDenyGrants?: readonly Grant[] | undefined
  inheritedToolDenyGrants?: readonly Grant[] | undefined
  parentSessionId?: string | undefined
  launchedBySessionId?: string | undefined
}
type Get = (id: string) => RefusalRow | undefined

function addOnce(into: Grant[], seen: Set<string>, grants: readonly Grant[] | undefined): void {
  for (const g of grants ?? []) {
    const key = JSON.stringify(g)
    if (!seen.has(key)) { seen.add(key); into.push(g) }
  }
}

/** `existing` and `more`, once each, in that order. */
export function unionGrants(existing: readonly Grant[] | undefined, more: readonly Grant[]): Grant[] {
  const out: Grant[] = []
  const seen = new Set<string>()
  addOnce(out, seen, existing)
  addOnce(out, seen, more)
  return out
}

/** What the session inherits right now: its own copy, and the refusals of each launcher still known. Empty (and cheap) when nothing was inherited. */
export function inheritedRefusalsOf(sessionId: string, get: Get): Grant[] {
  const row = get(sessionId)
  if (row === undefined || (row.parentSessionId === undefined && row.launchedBySessionId === undefined && !row.inheritedToolDenyGrants?.length)) return []
  const out: Grant[] = []
  const seen = new Set<string>()
  addOnce(out, seen, row.inheritedToolDenyGrants)
  for (const id of launcherIdsOf(sessionId, get).ids) {
    const l = get(id)
    addOnce(out, seen, l?.toolDenyGrants)
    addOnce(out, seen, l?.inheritedToolDenyGrants)
  }
  return out
}

/** The copy a session started under these launchers (its lineage parent and the launcher the daemon attested) takes, for the day one is gone. Spread into the new descriptor. */
export function inheritedAtSpawn(launchers: ReadonlyArray<string | undefined>, get: Get, given?: readonly Grant[]): { inheritedToolDenyGrants?: Grant[] } {
  const own: Grant[] = []
  const seen = new Set<string>()
  addOnce(own, seen, given) // what a caller that knows more (an agent step of a run) hands over
  for (const id of new Set(launchers)) {
    if (id === undefined) continue
    addOnce(own, seen, get(id)?.toolDenyGrants)
    addOnce(own, seen, inheritedRefusalsOf(id, get))
  }
  return own.length > 0 ? { inheritedToolDenyGrants: own } : {}
}
