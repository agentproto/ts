/**
 * Retention and compaction of the parked follow journal
 * (`follows-parked.jsonl`): digests that could not be delivered because their
 * follower was not alive, kept so a later respawn can replay them.
 *
 * A follower that ended on purpose is never revived by the daemon, but a human
 * can still bring it back (a prompt to the row, an unarchive), and it then
 * gets what was parked for it. So a line is dropped only when nothing can
 * plausibly come back for it any more, see {@link isParkedDigestExpired}.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs"

import { isRetired, resolveSuccessor } from "../automation/session-retirement.js"
import type { SessionDescriptor } from "../sessions/contract.js"

/** How long a parked digest, and the end of its follower, must lie in the
 *  past before the digest is dropped: 30 days. */
export const PARKED_DIGEST_RETENTION_MS = 30 * 24 * 60 * 60_000

export interface ParkedDigest {
  follower?: string
  text?: string
  urgency?: string
  /** Parked for a permanent follow: kept until delivered. */
  permanent?: boolean
  /** ISO instant the digest was parked. */
  ts?: string
}

/** True when one of the follows (by id) is permanent: only digests parked on
 *  behalf of such a follow are exempt from the retention drop. */
export function anyPermanentFollow(store: { get(id: string): { permanent?: boolean } | undefined }, followIds: Iterable<string> | undefined): boolean {
  for (const id of followIds ?? []) if (store.get(id)?.permanent === true) return true
  return false
}

type Lookup = (id: string) => SessionDescriptor | undefined

const olderThanRetention = (iso: string | undefined, nowMs: number): boolean => {
  const at = Date.parse(iso ?? "")
  return Number.isFinite(at) && nowMs - at > PARKED_DIGEST_RETENTION_MS
}

/** Retired, not alive, and every recorded end instant is past the retention.
 *  No recorded instant counts as "maybe recent". */
function endedLongAgo(desc: SessionDescriptor, nowMs: number): boolean {
  if (desc.status === "running" || desc.status === "starting" || !isRetired(desc)) return false
  const ends = [desc.endedAt, desc.retiredAt, desc.archivedAt].filter(at => at !== undefined)
  return ends.length > 0 && ends.every(at => olderThanRetention(at, nowMs))
}

/**
 * True when a parked digest can be dropped. All of these must hold:
 *   - it was parked longer ago than {@link PARKED_DIGEST_RETENTION_MS} (a line
 *     with no readable `ts` is kept);
 *   - its follower no longer exists, or is retired and ended that long ago. A
 *     row that merely died (crashed, reaped, daemon restart) is kept: it can
 *     be resumed;
 *   - the same goes for the end of the follower's successor chain, if any.
 */
export function isParkedDigestExpired(entry: ParkedDigest, peek: Lookup, nowMs: number): boolean {
  if (entry.permanent === true || typeof entry.follower !== "string" || !olderThanRetention(entry.ts, nowMs)) return false
  const desc = peek(entry.follower)
  if (!desc) return true
  if (!endedLongAgo(desc, nowMs)) return false
  const headId = resolveSuccessor(peek, entry.follower)
  const head = headId === undefined ? undefined : peek(headId)
  return head === undefined || endedLongAgo(head, nowMs)
}

/**
 * Rewrite the journal without the `delivered` lines and without the `expired`
 * candidates that are still expired. It re-reads the file, so a digest parked
 * while a replay was sending survives, and re-checks the candidates, so a
 * follower revived in the meantime keeps its lines. Returns the number of
 * expired lines dropped. Throws when the journal cannot be rewritten.
 */
export function compactParkedJournal(
  path: string,
  delivered: readonly string[],
  expired: ReadonlySet<string>,
  stillExpired: (entry: ParkedDigest) => boolean,
): number {
  const remaining = readFileSync(path, "utf8").split("\n").filter(l => l.trim())
  for (const line of delivered) {
    const at = remaining.indexOf(line)
    if (at >= 0) remaining.splice(at, 1)
  }
  const kept = remaining.filter(line => !expired.has(line) || !stillExpired(JSON.parse(line) as ParkedDigest))
  if (delivered.length === 0 && kept.length === remaining.length) return 0
  const tmp = `${path}.tmp`
  writeFileSync(tmp, kept.length > 0 ? kept.join("\n") + "\n" : "", { mode: 0o600 })
  renameSync(tmp, path)
  return remaining.length - kept.length
}
