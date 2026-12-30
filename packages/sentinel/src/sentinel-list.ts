/**
 * Filtering for `sentinel_list` and `GET /sentinels`: who watches what, without
 * dragging every record of the daemon (expired ones included) into the answer.
 *
 * Filters combine with AND. A record that is over (`expired`) is left out unless
 * asked for (`status` naming it, or `includeEnded`), and the answer says how
 * many it left out, so an empty list is never read as "no watch".
 */

import { sentinelPlatform } from "./platform.js"
import { viewStatus, type Sentinel, type SentinelStatus, type SentinelViewStatus } from "./sentinel-store.js"

export const SENTINEL_STATUSES: readonly SentinelViewStatus[] = [
  "active",
  "awaiting_login",
  "paused",
  "expired",
  "orphaned",
  "error",
]

/** Statuses that mean the watch is over. `orphaned` and `error` are not: a
 *  watch joins an orphaned sentinel again, and `error` is a live one in trouble. */
const ENDED_STATUSES: ReadonlySet<SentinelViewStatus> = new Set<SentinelStatus>(["expired"])

export const DEFAULT_LIST_LIMIT = 50
export const MAX_LIST_LIMIT = 1000

export interface SentinelListQuery {
  /** Delivery target session. */
  sessionId?: string
  /** One or several statuses. */
  status?: readonly SentinelViewStatus[]
  /** Exact subject, or a trailing `*` prefix; a PR URL is read as its subject. */
  subject?: string
  /** Bring ended records back. Implied when `status` names an ended status. */
  includeEnded?: boolean
  /** Newest first, cut here. Default 50; 0 = no cut. */
  limit?: number
}

export interface SentinelListSelection {
  sentinels: Sentinel[]
  /** Records matching the filters that the answer could return (ended ones left out are not counted). */
  total: number
  /** Ended records that matched the other filters and were left out. */
  endedOmitted: number
  truncated?: true
}

/** The subject to compare with: a PR URL becomes `github:owner/repo#n`. */
function normaliseSubject(subject: string): string {
  const pr = /^https?:\/\//.test(subject) ? sentinelPlatform().github.parsePrUrl(subject) : undefined
  return pr ? `github:${pr.repo}#${pr.number}` : subject
}

function matchesSubject(sentinel: Sentinel, wanted: string): boolean {
  const prefix = wanted.endsWith("*") ? wanted.slice(0, -1) : undefined
  return sentinel.spec.match.some(c => (prefix !== undefined ? c.subject.startsWith(prefix) : c.subject === wanted))
}

export function selectSentinels(all: readonly Sentinel[], query: SentinelListQuery): SentinelListSelection {
  const wantedSubject = query.subject ? normaliseSubject(query.subject) : undefined
  const statuses = query.status && query.status.length > 0 ? new Set(query.status) : undefined
  const endedWanted = query.includeEnded === true || (statuses !== undefined && [...statuses].some(s => ENDED_STATUSES.has(s)))

  const matching = all.filter(
    s =>
      (query.sessionId === undefined || (s.spec.target.kind === "session" && s.spec.target.sessionId === query.sessionId)) &&
      (statuses === undefined || statuses.has(viewStatus(s))) &&
      (wantedSubject === undefined || matchesSubject(s, wantedSubject)),
  )
  const kept = endedWanted ? matching : matching.filter(s => !ENDED_STATUSES.has(s.status))
  const endedOmitted = matching.length - kept.length

  const limit = query.limit === undefined ? DEFAULT_LIST_LIMIT : query.limit
  const newestFirst = [...kept].sort((a, b) => b.createdTs - a.createdTs)
  const cut = limit > 0 && newestFirst.length > limit
  return {
    sentinels: cut ? newestFirst.slice(0, limit) : newestFirst,
    total: kept.length,
    endedOmitted,
    ...(cut ? { truncated: true as const } : {}),
  }
}

/** Parse the query string of `GET /sentinels`. `error` is a message for a 400. */
export function parseListQuery(params: URLSearchParams): { query: SentinelListQuery } | { error: string } {
  const query: SentinelListQuery = {}
  const sessionId = params.get("sessionId")
  if (sessionId) query.sessionId = sessionId
  const subject = params.get("subject")
  if (subject) query.subject = subject
  const statuses = params.getAll("status").flatMap(v => v.split(",")).map(v => v.trim()).filter(Boolean)
  const bad = statuses.filter(s => !SENTINEL_STATUSES.includes(s as SentinelViewStatus))
  if (bad.length > 0) return { error: `unknown status ${bad.join(", ")}; use ${SENTINEL_STATUSES.join(", ")}` }
  if (statuses.length > 0) query.status = statuses as SentinelViewStatus[]
  const ended = params.get("includeEnded")
  if (ended !== null) query.includeEnded = ended === "true" || ended === "1"
  const limit = params.get("limit")?.trim()
  // `?limit=` (empty) is absent, not 0: it must not switch the cut off.
  if (limit) {
    const n = Number(limit)
    if (!Number.isInteger(n) || n < 0 || n > MAX_LIST_LIMIT) return { error: `limit must be an integer from 0 to ${MAX_LIST_LIMIT}` }
    query.limit = n
  }
  return { query }
}
