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
 * A verified orchestrator scope token (`/mcp/orchestrator`, rule 9) is a proof
 * of its own kind, `scope`: the caller sets it after checking the token, it is
 * never an anonymous call and never "would have been refused".
 *
 * Pure: the checks are passed in.
 */

export type CallerProof =
  | { kind: "operator" }
  /**
   * The call came through a paired device's channel (`origin`: `paired:<code>`).
   * It proves the call went through that device, never that the operator wanted
   * it, nor that the owner is present: any script served on the page origin of a
   * paired phone is `paired` too. It never proves an operator identity at launch,
   * never seals rules, and never changes `defaults.identity.anonymousOperator`.
   * Code that tests for `operator` must not accept it unless it chose to.
   */
  | { kind: "paired"; origin: string }
  | { kind: "session"; sessionId: string }
  | { kind: "scope" }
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
  verifyOperatorProof: (proof: string) => boolean | { paired: string }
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
    const verdict = e.verifyOperatorProof(e.operatorProof)
    if (verdict === false) return { kind: "invalid", of: "operator-proof" }
    return verdict === true ? { kind: "operator" } : { kind: "paired", origin: verdict.paired }
  }
  if (e.claimedSessionId !== undefined) return { kind: "claim", claimedSessionId: e.claimedSessionId }
  return { kind: "anonymous" }
}

/**
 * Does the host serve this call as the operator today? Everything but a
 * proven session or scope does: a claim carries no proof, and AIP-46 rule 7 evaluates
 * an external id as anonymous.
 */
export function actsAsOperatorToday(p: CallerProof): boolean {
  return p.kind !== "session" && p.kind !== "scope"
}

/**
 * Would a host that stopped serving unproven callers as the operator refuse
 * this call? Everything except a proven operator, a paired device, a proven session and a verified scope.
 *
 * Read the counts with care: this is what a closed act WOULD refuse, act by
 * act. A zero here for one act does not make the next one safe to close; the
 * next step closes acts one at a time, each after its own count, and a claim
 * from a session whose token was never deliverable (`undelivered`, rule 8)
 * is never refused whatever the count says.
 */
export function wouldBeRefused(p: CallerProof): boolean {
  return p.kind !== "operator" && p.kind !== "paired" && p.kind !== "session" && p.kind !== "scope"
}
