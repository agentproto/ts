/**
 * Claims on one-shot follows (`SessionFollow.once`).
 *
 * A one-shot follow is created by the `session_monitor` wait adapter while a
 * tool job is open. When the follow engine fires it, it first asks here
 * whether a job still wants the event: if so the job is settled with the event
 * and the follow digest is NOT sent (the job report is the only prompt). If
 * not (daemon restart: the follow survived on disk, the job did not), the
 * engine delivers the ordinary digest, through the path that revives a dead
 * follower.
 *
 * Module scope on purpose: the daemon builds one MCP server per connection,
 * and the follow engine is a process-level singleton.
 */

import type { SessionEvent } from "../sessions/event-bus.js"

/** Returns true when an open job took the event (no digest), false when none did. */
export type OnceFollowClaim = (ev: SessionEvent) => boolean

const claims = new Map<string, OnceFollowClaim>()

/** Register the claim of a one-shot follow. Returns the function that drops it. */
export function claimOnceFollow(followId: string, claim: OnceFollowClaim): () => void {
  claims.set(followId, claim)
  return () => {
    if (claims.get(followId) === claim) claims.delete(followId)
  }
}

/** True when an open job holds `followId`. */
export function hasOnceFollowClaim(followId: string): boolean {
  return claims.has(followId)
}

/**
 * The follow `followId` fired on `ev` (already removed from the store). True
 * when an open job took the event and the digest must not be sent. The claim
 * is used up either way.
 */
export function fireOnceFollow(followId: string, ev: SessionEvent): boolean {
  const claim = claims.get(followId)
  if (!claim) return false
  claims.delete(followId)
  try {
    return claim(ev)
  } catch (err) {
    console.warn(`[session-follow] one-shot claim ${followId} failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}
