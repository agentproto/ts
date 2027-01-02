/**
 * The page route's own brake, sized by what a stranger can spend without ever being able to close the owner's door.
 *
 * Two facts decide the shape. Behind a tunnel the connection's address means nothing and a forwarded-for header never does, so
 * nothing here is counted by address. And while a channel identity can be PROVEN, being provable is not the same as being the
 * person this card went to: anyone the channel vouches for who speaks to the bot can produce a valid proof. Spending the allowances a
 * legitimate opener needs on that would let a stranger lock the card's human out of the only place they can answer it.
 *
 * So the brake has two families, and only one of them can ever refuse the owner:
 * - the allowances of a PROVEN identity, spent per request and per identity, once the exchange accepted that identity — these
 *   belong to whoever the card's human is, and nobody else can spend them;
 * - an allowance for attempts that got nowhere (a proof that did not verify, or an identity that was not the card's), capped by
 *   request and for the whole route, on counters of their own — a stranger's patience is spent here and here only.
 *
 * The request key is a stranger's own string, so the tables are bounded: the oldest key makes room for a new one.
 */

export interface PageAttemptLimits {
  /** Exchanges one request may see from its proven human inside the window. */
  perRequest: number
  /** Exchanges one PROVEN identity may make inside the window, on any request. */
  perIdentity: number
  /** Attempts that get nowhere on one request, inside the window. */
  unprovenPerRequest: number
  /** Attempts that get nowhere on the whole route, inside the window. */
  unprovenWhole: number
  windowMs: number
  /** How many distinct request keys are remembered at once. */
  maxRequests: number
}

export const PAGE_ATTEMPT_LIMITS: PageAttemptLimits = {
  perRequest: 10,
  perIdentity: 20,
  unprovenPerRequest: 30,
  unprovenWhole: 300,
  windowMs: 60_000,
  maxRequests: 500,
}

/** Why an attempt is refused. Outward this is one answer; locally each one is a line of its own. */
export type PageAttemptRefusal = "too_many_for_this_request" | "too_many_for_you" | "too_many_unproven"

export interface PageAttempts {
  /**
   * Spent once an exchange has accepted the identity it proved: this request's allowance, then this identity's own. Nothing else
   * can spend these, which is why an exhausted request never costs its human the answer.
   */
  afterProof(identityId: string, claimedApprovalId: string | undefined): PageAttemptRefusal | undefined
  /**
   * Spent when an attempt got nowhere: a proof that did not verify, or an identity that was not the card's. Its own counters, so
   * this is a limit on strangers and never on the owner.
   */
  afterFailedProof(claimedApprovalId: string | undefined): PageAttemptRefusal | undefined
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

type Window = ReturnType<typeof windowOf>

export function createPageAttempts(limits: PageAttemptLimits = PAGE_ATTEMPT_LIMITS, clock: () => number = Date.now): PageAttempts {
  const requests = new Map<string, Window>()
  const identities = new Map<string, Window>()
  const failed = new Map<string, Window>()
  const window = (): Window => windowOf(clock, limits.windowMs)
  const failedWhole = window()

  /** Spends one hit on a keyed window, making room in a bounded table. Answers whether the key's own cap is now exceeded. */
  const spend = (table: Map<string, Window>, key: string, cap: number): boolean => {
    let entry = table.get(key)
    if (entry === undefined) {
      // The oldest key makes room: a table keyed by a stranger's string must not grow with their patience.
      if (table.size >= limits.maxRequests) {
        const oldest = table.keys().next()
        if (!oldest.done) table.delete(oldest.value)
      }
      entry = window()
      table.set(key, entry)
    }
    return entry.spend() > cap
  }

  const keyed = (claimedApprovalId: string | undefined): string | undefined => {
    const key = claimedApprovalId?.trim()
    return key === undefined || key === "" ? undefined : key
  }

  return {
    afterProof(identityId, claimedApprovalId) {
      const request = keyed(claimedApprovalId)
      if (request !== undefined && spend(requests, request, limits.perRequest)) return "too_many_for_this_request"
      // A proof that names nobody is not counted against anyone: there is no identity to spend on.
      const identity = identityId.trim()
      if (identity === "" || !spend(identities, identity, limits.perIdentity)) return undefined
      return "too_many_for_you"
    },
    afterFailedProof(claimedApprovalId) {
      const whole = failedWhole.spend()
      const request = keyed(claimedApprovalId)
      const here = request !== undefined && spend(failed, request, limits.unprovenPerRequest)
      return whole > limits.unprovenWhole || here ? "too_many_unproven" : undefined
    },
  }
}
