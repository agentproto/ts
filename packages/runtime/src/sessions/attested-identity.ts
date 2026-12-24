/**
 * The one place that says who a caller is, for every decision keyed on an
 * agent: the AIP-9 operator reference the daemon fixed when it launched the
 * session (`SessionDescriptor.operator`), or "not identified".
 *
 * It reads the sessions registry and nothing else. It never looks at a label
 * (`label`, `operatorLabel`), a name sent over HTTP, a tool argument or a
 * `callerSessionId` that is only declared: those can be chosen by the caller or
 * changed by a tool a model can call. A row the daemon did not launch (an
 * `external` row such as a Claude Desktop conversation) and the shared
 * `claude-desktop` identity carry no operator, so they are never identified.
 *
 * An unidentified caller is not an error: it is a value the callers of this
 * function must treat as the strictest case (no delegation, no looser verdict).
 *
 * The operator on a row is the one the launch NAMED. It counts as the session's
 * identity only when the launch proved it: the call carried the operator proof,
 * or the caller was a proved session of the same operator (`operatorProved`,
 * written by the daemon alone, in `spawn-steps-intake.ts`). A session whose
 * operator was named without proof is `identified` but not `proved`: the rules
 * written for its operator still hold it back (`ask`, `deny`), but they never
 * let it through (`allow`) and it never answers as that operator's delegate.
 * An absent or non-boolean flag (a row written before the flag existed) is false.
 */

import { SHARED_CLAUDE_DESKTOP_ID } from "../messaging/session-message.js"
import { canonicalOperatorRef } from "./operator.js"

/** Why a caller is not identified. */
export type UnidentifiedReason =
  /** The registry has no row for the session. */
  | "unknown_session"
  /** The shared `claude-desktop` name: it names a host, not a conversation. */
  | "shared_identity"
  /** A row the daemon did not launch (a declared `cc:<id>`, a bridge row). */
  | "external"
  /** A session launched without an operator, or an older one that predates it. */
  | "no_operator"

export type AttestedIdentity =
  | { identified: true; /** Canonical operator ref (`operator:<slug>[@<owner>/<workspace>]`). */ operator: string; /** The launch proved it (see above). */ proved: boolean }
  | { identified: false; reason: UnidentifiedReason }

/** The registry facts this function is allowed to read. */
export interface IdentityRow {
  kind?: string | undefined
  operator?: string | undefined
  /** Read as `=== true`: anything else (absent, a string, `1`) is false. */
  operatorProved?: unknown
}

export function attestedIdentityOf(id: string | undefined, row: IdentityRow | undefined): AttestedIdentity {
  if (id === SHARED_CLAUDE_DESKTOP_ID) return { identified: false, reason: "shared_identity" }
  if (!row) return { identified: false, reason: "unknown_session" }
  if (row.kind === "external") return { identified: false, reason: "external" }
  // A stored ref that does not parse names nobody: not identified.
  const operator = row.operator === undefined ? undefined : canonicalOperatorRef(row.operator)
  return operator ? { identified: true, operator, proved: row.operatorProved === true } : { identified: false, reason: "no_operator" }
}

/**
 * The operator ref of a session whose launch PROVED it, or undefined. Everything that lets a session act as its
 * operator (a delegation, answering as a delegate, a responder step, the supervisor) reads this one. The author of a
 * request is read by {@link recognisedOperatorOf}, and what keeps a delegate from answering for it by
 * {@link namedOperatorOf}.
 */
export function attestedOperatorOf(id: string | undefined, row: IdentityRow | undefined): string | undefined {
  const identity = attestedIdentityOf(id, row)
  return identity.identified && identity.proved ? identity.operator : undefined
}

/**
 * The operator by which a request is RECOGNISED (is this the same requester as the one that opened it?): proved, or a row
 * that predates the proof (the flag absent, so a daemon launch the old reading attested). A launch that said `false` is
 * not recognised. It never gives a session a right to act: only {@link attestedOperatorOf} does that.
 */
export function recognisedOperatorOf(id: string | undefined, row: IdentityRow | undefined): string | undefined {
  const identity = attestedIdentityOf(id, row)
  return identity.identified && (identity.proved || row?.operatorProved === undefined) ? identity.operator : undefined
}

/** The operator ref a session was launched with, proved or not: for comparing names and for the rules that only hold a session back. */
export function namedOperatorOf(id: string | undefined, row: IdentityRow | undefined): string | undefined {
  const identity = attestedIdentityOf(id, row)
  return identity.identified ? identity.operator : undefined
}
