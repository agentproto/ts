/**
 * Who may answer a harness permission or a parked workflow approval through a
 * model-callable tool, and what the daemon records when they do.
 *
 * AIP-7: agents never decide an approval. A signed decision comes only from a
 * declared human channel (`ApprovalsEngine.decideByChannel`). A tool a model
 * can call (`permissions_respond`, `workflow_escalation_resolve`) therefore
 * never signs: it answers the request itself, and an orchestrator inside its
 * delegation does so as a "delegated answer", which withdraws any engine
 * approval linked to that request (`cancelled`, reason `delegated`) and
 * leaves an unsigned audit line (`ApprovalsEngine.recordDelegatedAnswer`).
 */

import { currentCallerProof } from "../operator-proof/context.js"
import type { ApprovalsEngine, DelegatedAnswerInput } from "./engine.js"
import { installedHarnessRequests } from "./harness-requests/installed.js"

/** The calling context a tool is mounted with. */
export interface AnswerCaller {
  /** Set on the scoped orchestrator gateway: the delegating session's subtree. */
  callerScope?: { ownerSessionId?: string }
  /** Trusted id of the calling agent session on the root gateway. */
  callerSessionId?: string
}

export type AnswerAuthority =
  /** An orchestrator answering inside its delegation (its own subtree). */
  | { kind: "delegate"; sessionId: string }
  /** The local operator's own call, no agent session behind it. */
  | { kind: "operator" }
  /** An agent session with no delegation. */
  | { kind: "refused" }

/** Classify the caller of an answering tool. A scoped gateway whose scope has
 *  no owner, and any agent session on the root gateway, hold no delegation. */
export function answerAuthority(caller: AnswerCaller): AnswerAuthority {
  if (caller.callerScope) {
    const sessionId = caller.callerScope.ownerSessionId
    return sessionId ? { kind: "delegate", sessionId } : { kind: "refused" }
  }
  // Without a delegation, only these stand for the operator: a session token, a claim or an app's key never does, named or not.
  const proof = currentCallerProof()?.kind
  const standsForOperator = proof === undefined || proof === "operator" || proof === "paired" || proof === "anonymous"
  return caller.callerSessionId || !standsForOperator ? { kind: "refused" } : { kind: "operator" }
}

/** MCP tool result for a caller without delegation. */
export const NOT_DELEGATED_RESULT = {
  content: [
    {
      type: "text" as const,
      text: JSON.stringify({
        error: "not_delegated",
        message:
          "this session holds no delegation to answer permissions or approvals; " +
          "a human decides through an approval channel, an orchestrator only inside its own subtree",
      }),
    },
  ],
  isError: true as const,
}

/** What the answering tool needs besides its caller. */
export interface DelegatedAnswerDeps {
  /** The engine that records the audit line and withdraws linked approvals. */
  approvals?: Pick<ApprovalsEngine, "recordDelegatedAnswer">
  /** The delegation in force for an operator over a target, read now (`configDelegationResolver`). Absent: a delegate cannot approve a prompt a rule reserved. */
  resolveDelegation?: (operator: string, target: string) => Promise<{ until?: number } | undefined> | { until?: number } | undefined
  /** Engine approvals linked to a request; absent until a producer links them. */
  linkedApprovalIds?: (subject: DelegatedAnswerInput["subject"]) => readonly string[]
}

/** Prefix of the `who` a delegated answer carries (`delegated:<sessionId>`). */
export const DELEGATED_WHO_PREFIX = "delegated:"

/** The `who` recorded for a workflow approval answer: a delegate's answer is
 *  always `delegated:<sessionId>` (whatever `who` it passed), the operator's
 *  keeps its own `who`, defaulting to `human`. */
export function answerWho(authority: AnswerAuthority, requested: string | undefined): string {
  if (authority.kind === "delegate") return `${DELEGATED_WHO_PREFIX}${authority.sessionId}`
  // Words the daemon writes for itself or for a delegate are never an operator's to claim: they would be ledgered as the system or a delegate.
  const reserved = requested === "rule" || requested === "timeout" || requested === "cancelled" || requested?.startsWith(DELEGATED_WHO_PREFIX)
  return requested === undefined || reserved ? "human" : requested
}

/** App-ledger `by` for a workflow approval decision: daemon verdicts are
 *  `system`, a delegated answer is `delegated`, anything else is `human`. */
export function ledgerActorOf(who: string): "system" | "delegated" | "human" {
  if (who === "timeout" || who === "cancelled" || who === "rule") return "system"
  return who.startsWith(DELEGATED_WHO_PREFIX) ? "delegated" : "human"
}

/** Record that an orchestrator or the operator answered `subject`. Never signs.
 *  The answer has already taken effect, so a failing audit write is logged and
 *  reported (`auditFailed`), never thrown. */
export async function noteDelegatedAnswer(
  deps: DelegatedAnswerDeps,
  authority: AnswerAuthority,
  subject: DelegatedAnswerInput["subject"],
  outcome: string,
): Promise<{ auditFailed?: true }> {
  if (!deps.approvals || authority.kind === "refused") return {}
  try {
    await deps.approvals.recordDelegatedAnswer({
      ...(authority.kind === "delegate" ? { delegateSessionId: authority.sessionId } : {}),
      subject,
      outcome,
      approvalIds: (deps.linkedApprovalIds ?? installedHarnessRequests()?.linkedApprovalIds)?.(subject) ?? [],
    })
    return {}
  } catch (err) {
    console.warn(
      `delegated answer for ${subject.kind} ${subject.id} took effect but its audit write failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { auditFailed: true }
  }
}
