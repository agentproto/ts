import { readFileSync, renameSync } from "node:fs"

import { isRetired } from "../automation/session-retirement.js"
import { isLiveSession } from "../orchestration/lineage-handover.js"
import { isReviewOrWorkflowSession } from "./list-filters.js"
import type { SessionDescriptor } from "./types.js"

/** Ordinary history budget per workspace. Operational rows have their own lifetime. */
const HISTORY_CAP = 200

export function readHistorySnapshot(path: string): SessionDescriptor[] {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return []
  }
  let parsed: { sessions?: SessionDescriptor[] } | null
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Keep malformed bytes available for recovery before the next snapshot replaces them.
    const quarantine = `${path}.corrupt-${Date.now()}`
    try {
      renameSync(path, quarantine)
      console.warn(`[sessions] history file ${path} is malformed — quarantined to ${quarantine} and starting this bucket empty`)
    } catch {
      console.warn(`[sessions] history file ${path} is malformed and could not be quarantined — ignoring`)
    }
    return []
  }
  return Array.isArray(parsed?.sessions)
    ? parsed.sessions.filter(row => row && typeof row.id === "string")
    : []
}

/** A child and its parent can persist in different buckets. Compute the
 *  closure over all snapshots before applying any bucket's history cap. */
export function historyLineageIds(buckets: Iterable<SessionDescriptor[]>): Set<string> {
  const byId = new Map<string, SessionDescriptor>()
  for (const rows of buckets) {
    for (const row of rows) {
      if (!byId.has(row.id)) byId.set(row.id, row)
    }
  }
  const pending: string[] = []
  for (const row of byId.values()) {
    if (isRetired(row)) continue
    if (row.keepAlive || isLiveSession(row)) pending.push(row.id)
    // A graceful shutdown already marked local children dead. Their later
    // restart still needs the old parent and its declared successor.
    if (row.endedReason === "daemon-restart" && row.parentSessionId) pending.push(row.parentSessionId)
  }
  const retained = new Set<string>()
  for (let i = 0; i < pending.length; i++) {
    const id = pending[i]!
    const row = byId.get(id)
    if (!row || retained.has(id)) continue
    retained.add(id)
    if (row.parentSessionId) pending.push(row.parentSessionId)
    if (row.succeededBy) pending.push(row.succeededBy)
  }
  return retained
}

export function selectHistoryRows(rows: SessionDescriptor[], retained: ReadonlySet<string>): SessionDescriptor[] {
  const byNewestStart = (a: SessionDescriptor, b: SessionDescriptor) => b.startedAt.localeCompare(a.startedAt)
  const history = rows.filter(row => !retained.has(row.id)).sort(byNewestStart)
  // Keep the most recent ordinary history, with review and workflow rows
  // filling the remaining budget after the other sessions in the bucket.
  return [
    ...rows.filter(row => retained.has(row.id)),
    ...[
      ...history.filter(row => !isReviewOrWorkflowSession(row)),
      ...history.filter(isReviewOrWorkflowSession),
    ].slice(0, HISTORY_CAP),
  ]
}
