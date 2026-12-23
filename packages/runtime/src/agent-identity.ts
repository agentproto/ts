/**
 * The agent identity of a session, for everything that is owed to an agent
 * rather than to a session (follow-ups, agent-wide approval consumption, the
 * wake of an agent).
 *
 * It is the session's `operatorLabel` and nothing else: that stamp is set only
 * by the operator (an operator spawn with no caller session, or
 * `agent_set_operator_label`) and survives restarts. The mutable `label` is
 * display text any session can choose or change by renaming itself, so it
 * proves nothing. A child session (it has a parent) may carry an
 * `operatorLabel` that only names it inside its family, so it never counts
 * either: the identity belongs to root sessions.
 *
 * Compared case-insensitively and trimmed, like every other follow-up owner.
 */

import type { SessionDescriptor } from "./sessions/types.js"

export function agentIdentityOf(
  desc: Pick<SessionDescriptor, "operatorLabel" | "parentSessionId" | "kind"> | undefined,
): string | undefined {
  // An external row (a Claude Desktop conversation) is not launched by the
  // daemon: a label on it names no agent.
  if (!desc || desc.parentSessionId || desc.kind === "external") return undefined
  const v = desc.operatorLabel?.trim().toLowerCase()
  return v ? v : undefined
}
