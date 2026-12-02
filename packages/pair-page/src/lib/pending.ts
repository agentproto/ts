/**
 * Page-side helpers for a resumable pending pairing (see
 * `@agentproto/pairing` `PendingPairingRecord`). Kept free of DOM-only imports
 * so the selection rule is unit-testable without a browser.
 */

import type { PendingPairingRecord } from "@agentproto/pairing"
import type { PageMode } from "./host"

export interface PendingSelection {
  /** The unexpired pending pairing to resume, if any. */
  resume?: PendingPairingRecord
  /** Stale records (offer expired) the caller must delete; never resumed. */
  expired: PendingPairingRecord[]
}

/**
 * Pick the pending pairing to resume on a page load.
 *
 * - On a daemon origin, only that daemon's record is eligible (§5.8: the page
 *   must never act on another daemon's pending pairing); on a preview host any
 *   record is, since every pairing shares the origin.
 * - A record whose offer has expired is the daemon's dropped pending pairing:
 *   it is reported for deletion and never resumed.
 * - If several are eligible, the newest wins (a fresh scan supersedes an older
 *   in-flight one).
 */
export function selectResumablePending(
  records: readonly PendingPairingRecord[],
  mode: PageMode,
  now: number,
): PendingSelection {
  const expired: PendingPairingRecord[] = []
  let resume: PendingPairingRecord | undefined
  for (const record of records) {
    const mine = mode.kind === "preview" || record.credential.fingerprint === mode.fingerprint
    if (!mine) continue
    if (!(Date.parse(record.expiresAt) > now)) {
      expired.push(record)
      continue
    }
    if (!resume || Date.parse(record.createdAt) > Date.parse(resume.createdAt)) resume = record
  }
  return { ...(resume ? { resume } : {}), expired }
}
