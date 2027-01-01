import { readFileSync, renameSync } from "node:fs"
import { dirname } from "node:path"

import { isRetired } from "../automation/session-retirement.js"
import { isLiveSession } from "../orchestration/lineage-handover.js"
import { coldSessionDescriptor, hasColdSession, isForgottenSession, markSessionForgotten } from "./cold-list.js"
import { isReviewOrWorkflowSession } from "./list-filters.js"
import { hardenHistoryFile, unsealRow } from "./sessions-at-rest.js"
import type { SessionDescriptor } from "./types.js"

/** Ordinary history budget per workspace. Operational rows have their own lifetime. */
const HISTORY_CAP = 200

/** `home` owns the seal key: the file's own directory for a pooled snapshot. */
export function readHistorySnapshot(path: string, home: string = dirname(path)): SessionDescriptor[] {
  hardenHistoryFile(path)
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
    ? parsed.sessions.filter(row => row && typeof row.id === "string").map(row => unsealRow(row, home))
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
  const sorted = [...rows].sort(byNewestStart)
  const ordered = [...sorted.filter(row => !isReviewOrWorkflowSession(row)), ...sorted.filter(isReviewOrWorkflowSession)]
  let ordinaryCount = 0
  return ordered.filter(row => retained.has(row.id) || ordinaryCount++ < HISTORY_CAP)
}

export function createColdHistory<T>({ persist, transcriptBaseDir, sessions, sourceBucketOf, restore }: {
  persist: boolean
  transcriptBaseDir: string
  sessions: Map<string, T>
  sourceBucketOf: Map<string, string>
  restore: (rows: SessionDescriptor[], slug?: string) => void
}) {
  const history = new Map<string, SessionDescriptor>()
  const forgottenHistory = new Set<string>()

  function restoreSnapshot(rows: SessionDescriptor[], retained: ReadonlySet<string>, slug?: string): void {
    const visible = rows.filter(row => !isForgottenSession(row.id, transcriptBaseDir))
    const selected = selectHistoryRows(visible, retained)
    restore(selected, slug)
    for (const row of selected) history.delete(row.id)
    for (const row of visible) {
      if (sessions.has(row.id) || history.has(row.id)) continue
      history.set(row.id, row)
      if (slug !== undefined) sourceBucketOf.set(row.id, slug)
    }
  }

  function readHistory(id: string): SessionDescriptor | undefined {
    const row = history.get(id)
    if (!row) return undefined
    return {
      ...row,
      cold: true,
      alive: false,
      pid: null,
      ...(row.status === "running" || row.status === "starting" ? { status: "killed" } : {}),
    }
  }

  // The transcript index establishes existence, but cannot restore ownership or ACLs.
  function readLegacyHistory(id: string): SessionDescriptor | undefined {
    if (!persist || forgottenHistory.has(id)) return undefined
    const saved = coldSessionDescriptor(id, transcriptBaseDir)
    if (saved?.id !== id) return undefined
    const { parentSessionId: _parent, allowPromptFrom: _policy, ...record } = saved
    return record
  }

  async function hasSessionForHistory(id: string): Promise<boolean> {
    if (sessions.has(id) || history.has(id)) return true
    return persist && !forgottenHistory.has(id) && hasColdSession(id, transcriptBaseDir)
  }

  function restoreHistory(id: string, legacy = false): T | undefined {
    const row = history.get(id) ?? (legacy ? readLegacyHistory(id) : undefined)
    if (!row) return undefined
    const { cold: _cold, ...desc } = row
    history.delete(id)
    restore([desc], sourceBucketOf.get(id))
    return sessions.get(id)
  }

  function forgetHistory(id: string): void {
    if (persist) markSessionForgotten(id, transcriptBaseDir)
    forgottenHistory.add(id)
  }

  return { history, forgetHistory, restoreSnapshot, readHistory, readLegacyHistory, hasSessionForHistory, restoreHistory }
}
