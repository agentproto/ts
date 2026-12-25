/**
 * Who is calling? The one function that answers (AIP-46 rules 1, 3, 5, 7).
 *
 * Order of evidence, strongest first:
 *   1. a session token: valid means the call is that session's, even when an
 *      operator proof is also presented (rule 1: never the operator's);
 *      present but invalid or contradicting the claim is `invalid`;
 *   2. an app-device token (a browser key under a device grant): valid means
 *      `app-device`; present but unusable is `invalid`, never anonymous;
 *   3. an operator proof, accepted only on a direct loopback request: valid
 *      means `operator`; presented but wrong, stale, for another request or
 *      from a forwarded request is `invalid`, never silently `anonymous`;
 *   4. a caller-session claim (an id with no proof): `claim`;
 *   5. nothing: `anonymous`.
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
  /**
   * The call carries a valid short-lived token issued to one browser key for
   * one app, under a device grant (`apps/device-grant`). It proves a browser
   * holding that key was authorised for that app; it is never `operator`,
   * never `paired`, never a session, and never proves the owner is present.
   * `deviceId` is the whole sha256 (hex) of the key's SPKI: compare it whole,
   * shorten it for display only.
   */
  | { kind: "app-device"; appId: string; deviceId: string; grantId: string }
  /**
   * The call came through the access the daemon opened for one session of one app (`apps/door`). Only that access builds it. It is
   * never `session` (which reaches every app), never served as the operator, and reaches its own app only.
   */
  | { kind: "app"; appId: string; sessionId: string }
  | { kind: "session"; sessionId: string }
  | { kind: "scope" }
  | { kind: "claim"; claimedSessionId: string }
  | { kind: "anonymous" }
  | { kind: "invalid"; of: "operator-proof" | "session-token" | "app-device-token" }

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
  /** Value of the app-device header, when present. */
  appDeviceToken?: string
  /** The app the request is addressed to; a token issued for another app is refused. */
  requestAppId?: string
  /**
   * What a device token stands for, or undefined when it is not a live token
   * (unknown, expired, revoked grant). Re-reads the grant on each call.
   */
  verifyAppDeviceToken?: (token: string) => { appId: string; deviceId: string; grantId: string } | undefined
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
  if (e.appDeviceToken !== undefined) {
    // Present but unusable (forwarded request, unknown, finished, revoked, issued for
    // another app) is `invalid`: the route refuses it. It never falls back to
    // `anonymous` or to `operator`, and it is never read as another proof.
    if (!e.loopbackDirect || e.verifyAppDeviceToken === undefined || e.requestAppId === undefined) return { kind: "invalid", of: "app-device-token" }
    const who = e.verifyAppDeviceToken(e.appDeviceToken)
    if (who === undefined || who.appId !== e.requestAppId) return { kind: "invalid", of: "app-device-token" }
    return { kind: "app-device", appId: who.appId, deviceId: who.deviceId, grantId: who.grantId }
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
 * proven session or scope does, except an `app-device` caller and an unusable
 * device token, which are never served as the operator: a claim carries no proof, and AIP-46 rule 7 evaluates
 * an external id as anonymous.
 */
export function actsAsOperatorToday(p: CallerProof): boolean {
  if (p.kind === "invalid" && p.of === "app-device-token") return false
  return p.kind !== "session" && p.kind !== "scope" && p.kind !== "app-device" && p.kind !== "app"
}

/**
 * Would a host that stopped serving unproven callers as the operator refuse
 * this call? Everything except a proven operator, a paired device, a proven session, a verified scope
 * and an app's own access, whose short list of tools is judged before (`apps/door/allowed.ts`).
 *
 * Read the counts with care: this is what a closed act WOULD refuse, act by
 * act. A zero here for one act does not make the next one safe to close; the
 * next step closes acts one at a time, each after its own count, and a claim
 * from a live session that could not be given a token (`undelivered`, rule 8)
 * is never refused whatever the count says.
 */
export function wouldBeRefused(p: CallerProof): boolean {
  return p.kind !== "operator" && p.kind !== "paired" && p.kind !== "session" && p.kind !== "scope" && p.kind !== "app"
}
