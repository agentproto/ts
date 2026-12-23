/**
 * Who is calling? The one function that answers (AIP-46 rules 1, 3, 5, 7).
 *
 * Order of evidence, strongest first:
 *   1. a session token: valid means the call is that session's, even when an
 *      operator proof is also presented (rule 1: never the operator's);
 *      present but invalid or contradicting the claim is `invalid`;
 *   2. an operator proof, accepted only on a direct loopback request: valid
 *      means `operator`; presented but wrong, stale, for another request or
 *      from a forwarded request is `invalid`, never silently `anonymous`;
 *   3. a caller-session claim (an id with no proof): `claim`;
 *   4. nothing: `anonymous`.
 *
 * Pure: the checks are passed in.
 */

export type CallerProof =
  | { kind: "operator" }
  | { kind: "session"; sessionId: string }
  | { kind: "claim"; claimedSessionId: string }
  | { kind: "anonymous" }
  | { kind: "invalid"; of: "operator-proof" | "session-token" }

export type CallerProofKind = CallerProof["kind"]

export interface CallerEvidence {
  /** Value of the operator-proof header, when present. */
  operatorProof?: string
  /** Does the request come straight from this machine (no proxy header)? */
  loopbackDirect: boolean
  /** Is the proof valid for THIS request (host, port, method, target, body, time)? */
  verifyOperatorProof: (proof: string) => boolean
  sessionToken?: string
  /** The session id the call claims (query, path or header), when present. */
  claimedSessionId?: string
  /** The session a token belongs to, or undefined when it is not a live token. */
  verifySessionToken: (token: string) => string | undefined
}

export function callerProof(e: CallerEvidence): CallerProof {
  if (e.sessionToken !== undefined) {
    const owner = e.verifySessionToken(e.sessionToken)
    // A token that names a different session than the claim contradicts it.
    if (owner !== undefined && (e.claimedSessionId === undefined || e.claimedSessionId === owner)) {
      return { kind: "session", sessionId: owner }
    }
    return { kind: "invalid", of: "session-token" }
  }
  if (e.operatorProof !== undefined) {
    if (!e.loopbackDirect) return { kind: "invalid", of: "operator-proof" }
    return e.verifyOperatorProof(e.operatorProof) ? { kind: "operator" } : { kind: "invalid", of: "operator-proof" }
  }
  if (e.claimedSessionId !== undefined) return { kind: "claim", claimedSessionId: e.claimedSessionId }
  return { kind: "anonymous" }
}

/**
 * Does the host serve this call as the operator today? Everything but a
 * proven session does: a claim carries no proof, and AIP-46 rule 7 evaluates
 * an external id as anonymous.
 */
export function actsAsOperatorToday(p: CallerProof): boolean {
  return p.kind !== "session"
}

/**
 * Would a host that stopped serving unproven callers as the operator refuse
 * this call? Everything except a proven operator and a proven session.
 *
 * Read the counts with care: this is what a closed act WOULD refuse, act by
 * act. A zero here for one act does not make the next one safe to close; the
 * next step closes acts one at a time, each after its own count, and a claim
 * from a session whose token was never deliverable (`undelivered`, rule 8)
 * is never refused whatever the count says.
 */
export function wouldBeRefused(p: CallerProof): boolean {
  return p.kind !== "operator" && p.kind !== "session"
}
