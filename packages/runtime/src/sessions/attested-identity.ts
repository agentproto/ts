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
  | { identified: true; /** Canonical operator ref (`operator:<slug>[@<owner>/<workspace>]`). */ operator: string }
  | { identified: false; reason: UnidentifiedReason }

/** The registry facts this function is allowed to read. */
export interface IdentityRow {
  kind?: string | undefined
  operator?: string | undefined
}

export function attestedIdentityOf(id: string | undefined, row: IdentityRow | undefined): AttestedIdentity {
  if (id === SHARED_CLAUDE_DESKTOP_ID) return { identified: false, reason: "shared_identity" }
  if (!row) return { identified: false, reason: "unknown_session" }
  if (row.kind === "external") return { identified: false, reason: "external" }
  // A stored ref that does not parse names nobody: not identified.
  const operator = row.operator === undefined ? undefined : canonicalOperatorRef(row.operator)
  return operator ? { identified: true, operator } : { identified: false, reason: "no_operator" }
}

/** The attested operator ref of a session, or undefined when it is not identified. */
export function attestedOperatorOf(id: string | undefined, row: IdentityRow | undefined): string | undefined {
  const identity = attestedIdentityOf(id, row)
  return identity.identified ? identity.operator : undefined
}
