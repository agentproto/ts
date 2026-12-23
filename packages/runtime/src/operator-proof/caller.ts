/**
 * Who is calling? The one function that answers (AIP-46 rules 1, 3 and 5).
 *
 * Order of evidence, strongest first:
 *   1. a session token: valid means the call is that session's, even when an
 *      operator credential is also presented (rule 1: never the operator's);
 *      present but invalid is `invalid`;
 *   2. the operator credential, accepted only on a direct loopback request:
 *      right means `operator`; presented but wrong, unverifiable or from a
 *      forwarded request is `invalid`, never silently `anonymous`;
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
  | { kind: "invalid"; of: "operator-credential" | "session-token" }

export type CallerProofKind = CallerProof["kind"]

export interface CallerEvidence {
  /** Value of the operator-credential header, when present. */
  operatorCredential?: string
  /** Does the request come straight from this machine (no proxy header)? */
  loopbackDirect: boolean
  verifyOperatorCredential: (presented: string) => boolean
  /** Session token presented, when present. */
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
  if (e.operatorCredential !== undefined) {
    if (!e.loopbackDirect) return { kind: "invalid", of: "operator-credential" }
    return e.verifyOperatorCredential(e.operatorCredential)
      ? { kind: "operator" }
      : { kind: "invalid", of: "operator-credential" }
  }
  if (e.claimedSessionId !== undefined) return { kind: "claim", claimedSessionId: e.claimedSessionId }
  return { kind: "anonymous" }
}

/** Does the host treat this call as the operator's today (rule 5), proven or not? */
export function actsAsOperatorToday(p: CallerProof): boolean {
  return p.kind === "operator" || p.kind === "anonymous" || p.kind === "invalid"
}

/** Would a host that stopped treating anonymous calls as the operator refuse this call? */
export function wouldBeRefused(p: CallerProof): boolean {
  return p.kind === "anonymous" || p.kind === "invalid"
}
