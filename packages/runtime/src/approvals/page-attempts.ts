/**
 * The page route's own brake.
 *
 * Everything here is counted on this route alone: a stranger spending the page's allowance can never cost the owner the thing
 * that still works without it — the native buttons on the card, which are decided by the chat channel and never look here.
 *
 * Two rules follow from what can be trusted behind a tunnel: the connection's address is not reliable and a forwarded-for
 * header never is, so nothing is counted by address. Instead a request's allowance and the route's own allowance are spent
 * BEFORE any proof is checked (they are all a stranger can consume), and an identity's allowance is spent only once the
 * exchange has PROVEN that identity — never for one that was merely declared.
 *
 * The request key is a stranger's own string: the table is bounded, and the oldest key makes room for a new one.
 */

export interface PageAttemptLimits {
  /** Attempts one request may see inside the window, whoever asks. */
  perRequest: number
  /** Attempts the whole route may see inside the window. */
  global: number
  /** Attempts one PROVEN identity may make inside the window. */
  perIdentity: number
  windowMs: number
  /** How many distinct request keys are remembered at once. */
  maxRequests: number
}

export const PAGE_ATTEMPT_LIMITS: PageAttemptLimits = {
  perRequest: 10,
  global: 200,
  perIdentity: 20,
  windowMs: 60_000,
  maxRequests: 500,
}

/** Why an attempt is refused. Outward this is one refusal; locally each one is a line of its own. */
export type PageAttemptRefusal = "too_many_for_this_request" | "too_many_here" | "too_many_for_you"

export interface PageAttempts {
  /** Spent before anything is verified: the route's own allowance, then this request's. */
  beforeProof(claimedApprovalId: string | undefined): PageAttemptRefusal | undefined
  /** Spent once an identity is proven. A declared one never reaches this. */
  afterProof(telegramUserId: string): PageAttemptRefusal | undefined
}

/** A sliding window: timestamps per key, pruned as they age out. It reads the clock on every touch, so a window can pass. */
function windowOf(clock: () => number, windowMs: number): { spend(): number } {
  let hits: number[] = []
  return {
    spend() {
      const at = clock()
      hits = hits.filter(previous => at - previous < windowMs)
      hits.push(at)
      return hits.length
    },
  }
}

export function createPageAttempts(limits: PageAttemptLimits = PAGE_ATTEMPT_LIMITS, clock: () => number = Date.now): PageAttempts {
  const now = (): number => clock()
  const requests = new Map<string, ReturnType<typeof windowOf>>()
  const identities = new Map<string, ReturnType<typeof windowOf>>()
  const whole = windowOf(now, limits.windowMs)

  const spend = (table: Map<string, ReturnType<typeof windowOf>>, key: string, cap: number, maxKeys: number): number => {
    let entry = table.get(key)
    if (entry === undefined) {
      // The oldest key makes room: a table keyed by a stranger's string must not grow with their patience.
      if (table.size >= maxKeys) {
        const oldest = table.keys().next()
        if (!oldest.done) table.delete(oldest.value)
      }
      entry = windowOf(now, limits.windowMs)
      table.set(key, entry)
    }
    const spent = entry.spend()
    return spent > cap ? spent : 0
  }

  return {
    beforeProof(claimedApprovalId) {
      // The route first: an exhausted route refuses everyone, and says only that.
      if (whole.spend() > limits.global) return "too_many_here"
      const key = claimedApprovalId?.trim()
      if (key === undefined || key === "") return undefined
      return spend(requests, key, limits.perRequest, limits.maxRequests) === 0 ? undefined : "too_many_for_this_request"
    },
    afterProof(telegramUserId) {
      const key = telegramUserId.trim()
      if (key === "") return undefined
      return spend(identities, key, limits.perIdentity, limits.maxRequests) === 0 ? undefined : "too_many_for_you"
    },
  }
}
