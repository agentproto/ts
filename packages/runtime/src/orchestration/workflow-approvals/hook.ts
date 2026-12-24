/**
 * The `approve` hook of a run: a `kind: "approval"` step parks the run until a human answers.
 *
 * Every parked step keeps its OWN entry (`pending`, keyed by `approvalId`): two approval steps parked at
 * once (a `parallel` step) never overwrite each other, and an answer names the step it is for. The run's
 * durable `awaitingApproval` record shows the oldest one still parked.
 *
 * Each parked step also opens a request in the approvals engine (when one is wired), so the same answer can
 * come from two doors: that request, or `workflow_escalation_resolve`. The first answer wins; the other door
 * finds the step gone. The request is a view, never the run: it is closed when the run ends, and a daemon
 * restart closes it for good (the run does not resume).
 */

import { randomUUID } from "node:crypto"
import type { ApprovalDecision, ApprovalRequest } from "@agentproto/workflow-runtime"
import type { WorkflowRun } from "@agentproto/run"
import type { ApprovalRequester } from "../../approvals/types.js"
import type { WorkflowRequests } from "../../approvals/workflow-requests/requests.js"
import { ledgerActorOf } from "../../approvals/delegated.js"
import type { AppStateEventInput } from "../../apps/state.js"
import type { SessionEventBus } from "../../sessions/event-bus.js"

/** One parked approval step of a live run. */
export interface PendingApproval {
  approvalId: string
  stepId: string
  prompt: string
  since: string
  resolve: (decision: ApprovalDecision) => void
  /** Set only on an approval re-registered after a restart: `sweep()` calls it once the approval is older than the configured TTL. */
  expire?: () => void
}

export interface ApproveHookDeps {
  state: { run: WorkflowRun; pendingApprovals?: Map<string, PendingApproval> }
  signal: AbortSignal
  sessionEvents: SessionEventBus
  persist?: () => void
  ledgerAppend?: (input: Omit<AppStateEventInput, "by" | "appRunId" | "item"> & { by?: AppStateEventInput["by"] }) => void
  /** The approvals engine's view of each parked step. */
  requests?: WorkflowRequests
  /** Who the requests are opened for: the session that launched the run, or the operator. */
  requester: ApprovalRequester
}

/** The parked entries of a run, oldest first. */
export const pendingOf = (state: { pendingApprovals?: Map<string, PendingApproval> }): PendingApproval[] => [...(state.pendingApprovals?.values() ?? [])]

/** Points the run's durable record at the oldest entry still parked, and the status at what is true. */
export function syncAwaiting(state: { run: WorkflowRun; pendingApprovals?: Map<string, PendingApproval> }): void {
  const first = pendingOf(state)[0]
  if (first) {
    state.run.awaitingApproval = { approvalId: first.approvalId, stepId: first.stepId, prompt: first.prompt, since: first.since }
  } else {
    state.run.awaitingApproval = undefined
    if (state.run.status === "awaiting-approval") state.run.status = "running"
  }
}

export function createApproveHook(deps: ApproveHookDeps): (req: ApprovalRequest) => Promise<boolean | ApprovalDecision> {
  const { state, signal, sessionEvents, persist, ledgerAppend, requests, requester } = deps
  return (req: ApprovalRequest) =>
    new Promise<boolean | ApprovalDecision>(resolve => {
      const approvalId = `wfappr_${randomUUID()}`
      const requestedAt = new Date().toISOString()
      const pending = state.pendingApprovals ?? (state.pendingApprovals = new Map())
      state.run.status = "awaiting-approval"

      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => finish({ approved: false, who: "cancelled" }, "run_ended")
      const finish = (decision: ApprovalDecision, how: "answered_elsewhere" | "run_ended" | "timeout" = "answered_elsewhere"): void => {
        // Only the first answer counts: the entry is gone before anything else runs.
        if (!pending.delete(approvalId)) return
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        syncAwaiting(state)
        persist?.()
        // The request is a view: nothing it does may keep the answer from the run.
        try { requests?.resolved(approvalId, how) } catch { /* the step is answered; the request closes on its own clock */ }
        sessionEvents.emit({
          type: "workflow:approval-resolved",
          runId: state.run.runId,
          approvalId,
          stepId: req.stepId,
          approved: decision.approved,
          who: decision.who,
          ...(decision.note !== undefined ? { note: decision.note } : {}),
          ts: new Date().toISOString(),
        })
        // The trame rule: the human decision writes the approval onto the ledger;
        // daemon verdicts carry `by: "system"`, a delegated answer `by: "delegated"`.
        ledgerAppend?.({
          stage: req.stepId,
          kind: "approval",
          by: ledgerActorOf(decision.who),
          payload: {
            approved: decision.approved,
            who: decision.who,
            ...(decision.note !== undefined ? { note: decision.note } : {}),
            runId: state.run.runId,
          },
        })
        resolve(decision)
      }
      pending.set(approvalId, { approvalId, stepId: req.stepId, prompt: req.prompt, since: requestedAt, resolve: (d: ApprovalDecision) => finish(d) })
      syncAwaiting(state)
      persist?.()
      sessionEvents.emit({
        type: "workflow:approval-requested",
        runId: state.run.runId,
        approvalId,
        stepId: req.stepId,
        prompt: req.prompt,
        approvers: [...req.approvers],
        ...(req.artifacts !== undefined ? { artifacts: [...req.artifacts] } : {}),
        requestedAt,
        ts: requestedAt,
      })
      if (req.timeoutMs !== undefined) timer = setTimeout(() => finish({ approved: false, who: "timeout" }, "timeout"), req.timeoutMs)
      signal.addEventListener("abort", onAbort, { once: true })
      try { requests?.open({
        runId: state.run.runId,
        approvalId,
        workflowId: req.workflowId,
        stepId: req.stepId,
        prompt: req.prompt,
        approvers: req.approvers,
        ...(req.artifacts !== undefined ? { artifacts: req.artifacts } : {}),
        requester,
        // The card was answered: the run takes it, once, as the same answer the tool door would give.
        decide: decision => {
          const entry = pending.get(approvalId)
          if (!entry) return false
          entry.resolve(decision)
          return true
        },
      }) } catch { /* no request: the step stays parked for the tool door */ }
    })
}
