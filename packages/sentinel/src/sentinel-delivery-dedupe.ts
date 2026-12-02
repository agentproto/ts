/**
 * Cross-sentinel delivery dedupe: one event id reaches one target session at
 * most once, however many sentinels match it.
 *
 * Each sentinel already dedupes its own stream (`SentinelStore.isSeen`), but
 * two sentinels can watch the same subject for the same session (an
 * auto-linked PR watch plus an explicit `sentinel_watch`, a re-pointed
 * executor sentinel landing on its supervisor). Without this guard each one
 * sends its own copy of the same event, so the session is woken twice.
 *
 * A claim is keyed on `(target session, event id)` and owned by the sentinel
 * that took it: the owner may retry its own send (a failed send releases the
 * claim; a batch flush that falls back to the per-event path re-enters with
 * the same owner), every other sentinel sees a duplicate. Memory is bounded
 * by a TTL and a hard entry cap; the oldest claims go first.
 */

export const DELIVERY_DEDUPE_TTL_MS = 60 * 60 * 1000
export const DELIVERY_DEDUPE_MAX_ENTRIES = 10_000

export interface DeliveryDedupeOptions {
  ttlMs?: number
  maxEntries?: number
  nowMs?: () => number
}

export interface DeliveryDedupe {
  /** Claims `(targetSessionId, eventId)` for `owner`. True when the owner may
   *  deliver (no claim yet, or its own); false when another sentinel already
   *  delivered (or is delivering) this event to this session. */
  claim(targetSessionId: string, eventId: string, owner: string): boolean
  /** Drops `owner`'s claim so a later retry (by anyone) can deliver. A claim
   *  held by another owner is left alone. */
  release(targetSessionId: string, eventId: string, owner: string): void
  readonly size: number
}

interface Claim {
  owner: string
  at: number
}

export function createDeliveryDedupe(opts: DeliveryDedupeOptions = {}): DeliveryDedupe {
  const ttlMs = opts.ttlMs ?? DELIVERY_DEDUPE_TTL_MS
  const maxEntries = Math.max(1, opts.maxEntries ?? DELIVERY_DEDUPE_MAX_ENTRIES)
  const nowMs = opts.nowMs ?? Date.now
  // Insertion order == claim order, so the first entries are the oldest.
  const claims = new Map<string, Claim>()

  const keyOf = (targetSessionId: string, eventId: string): string => `${targetSessionId}\u0000${eventId}`

  function prune(now: number): void {
    for (const [key, claim] of claims) {
      if (now - claim.at < ttlMs) break
      claims.delete(key)
    }
    while (claims.size >= maxEntries) {
      const oldest = claims.keys().next()
      if (oldest.done) break
      claims.delete(oldest.value)
    }
  }

  return {
    claim(targetSessionId, eventId, owner) {
      const now = nowMs()
      const key = keyOf(targetSessionId, eventId)
      const existing = claims.get(key)
      if (existing && now - existing.at < ttlMs) return existing.owner === owner
      if (existing) claims.delete(key)
      prune(now)
      claims.set(key, { owner, at: now })
      return true
    },
    release(targetSessionId, eventId, owner) {
      const key = keyOf(targetSessionId, eventId)
      if (claims.get(key)?.owner === owner) claims.delete(key)
    },
    get size() {
      return claims.size
    },
  }
}
