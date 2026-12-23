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

/**
 * What a claim answers when its one-shot follow matched `ev`:
 * - `skip`: the job waits for another event kind; the follow stays armed.
 * - `claimed`: the job took the event; the follow is consumed and no digest is sent.
 * - `digest`: the job cannot be told (its caller was superseded); the follow is consumed
 *   and the ordinary digest goes to the follower the follow now names.
 */
export type OnceFollowVerdict = "skip" | "claimed" | "digest"
export type OnceFollowClaim = (ev: SessionEvent) => OnceFollowVerdict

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
 * The follow `followId` matched `ev`. Without a claim (no job holds it: the
 * daemon restarted) the answer is `digest`. The claim is used up unless it
 * answers `skip`.
 */
export function fireOnceFollow(followId: string, ev: SessionEvent): OnceFollowVerdict {
  const claim = claims.get(followId)
  if (!claim) return "digest"
  try {
    const verdict = claim(ev)
    if (verdict !== "skip") claims.delete(followId)
    return verdict
  } catch (err) {
    claims.delete(followId)
    console.warn(`[session-follow] one-shot claim ${followId} failed: ${err instanceof Error ? err.message : String(err)}`)
    return "digest"
  }
}
