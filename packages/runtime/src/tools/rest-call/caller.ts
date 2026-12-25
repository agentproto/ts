/**
 * Who a `/tools` request is, decided before any tool is built (AIP-46 proof
 * levels). A session is proven by its token, never by naming itself: a claim
 * without the token is refused when the daemon delivered that session a token,
 * and otherwise runs as a bare claim (the session's recorded refusals apply, but
 * the grants its own manifest would carry are not given to a bare name).
 */

import type { ClaimOnlyClass, IdentityKind } from "../../identity-observations.js"

export interface ToolsCallerInput {
  /** The session the request names (query, path or header), trusted or not. */
  claim: string | undefined
  /** A session token header was sent, valid or not. */
  tokenPresented: boolean
  /** The session a valid token was minted for. */
  credentialSession: string | undefined
  /** What the claim names when it comes without a token. */
  claimClass: (id: string) => ClaimOnlyClass
}

export type ToolsCaller =
  | {
      readonly ok: true
      readonly callerSessionId?: string
      readonly credentialSessionId?: string
      /** Named a session without proving it: no grants from its manifest. */
      readonly bareClaim: boolean
    }
  | {
      readonly ok: false
      readonly code: "identity_unverified" | "identity_mismatch"
      /** How the refused caller identified itself, for the `GET /identity` refusal counters. */
      readonly kind: Extract<IdentityKind, "invalid_token" | "mismatch" | "claim_only">
      readonly message: string
    }

export function decideToolsCaller(input: ToolsCallerInput): ToolsCaller {
  const { claim, tokenPresented, credentialSession } = input
  if (tokenPresented && credentialSession === undefined) {
    return { ok: false, code: "identity_unverified", kind: "invalid_token", message: "the session token presented is malformed, unknown or revoked" }
  }
  if (credentialSession !== undefined) {
    if (claim !== undefined && claim !== credentialSession) {
      return { ok: false, code: "identity_mismatch", kind: "mismatch", message: "the caller session claim names a session other than the one its session token was minted for" }
    }
    return { ok: true, callerSessionId: credentialSession, credentialSessionId: credentialSession, bareClaim: false }
  }
  if (claim === undefined) return { ok: true, bareClaim: false }
  if (input.claimClass(claim) === "delivered") {
    return { ok: false, code: "identity_unverified", kind: "claim_only", message: "the request claims a daemon-spawned session without that session's token" }
  }
  return { ok: true, callerSessionId: claim, bareClaim: true }
}
