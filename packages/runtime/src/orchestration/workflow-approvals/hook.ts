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
import type { StepRuling } from "../../approvals/workflow-requests/ruling.js"
import type { WorkflowRequests } from "../../approvals/workflow-requests/requests.js"
import { forgetRuledPermission, markRuledPermission } from "../../approvals/call-gate/ruled-permissions.js"
import { maskSecrets } from "../../approvals/mask-secrets.js"
import { workflowTarget } from "../../permissions/target-id.js"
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
  state: {
    run: WorkflowRun
    pendingApprovals?: Map<string, PendingApproval>
    /** What `on_timeout: cancel` needs to cancel the run, as `WorkflowRunner.cancel` does. */
    cancelled?: boolean
    abort?: AbortController
    eventLog?: { append: (event: { type: "run.cancelled"; data: Record<string, never> }) => unknown }
  }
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

/** A run read back from its file, with the text of its parked step masked: a record written before the text was masked shows it masked from the first read, whatever the state of the run. The text is masked when it is read: the file of such a run is rewritten only by its next save, never at start. */
export function maskedAwaiting<R extends WorkflowRun | undefined>(run: R): R {
  const aa = run?.awaitingApproval
  if (run && aa && typeof aa.prompt === "string") run.awaitingApproval = { ...aa, prompt: maskSecrets(aa.prompt) }
  return run
}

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
      // Everything that shows the step's text (the run record, `workflow_status`, the event, the message to the caller) shows it with credential-shaped spans hidden; the request masks its own copy.
      const shownPrompt = maskSecrets(req.prompt)

      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => finish({ approved: false, who: "cancelled" }, "run_ended")
      const finish = (decision: ApprovalDecision, how: "answered_elsewhere" | "run_ended" | "timeout" = "answered_elsewhere"): void => {
        // Only the first answer counts: the entry is gone before anything else runs.
        if (!pending.delete(approvalId)) return
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        forgetRuledPermission(approvalId)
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
      pending.set(approvalId, { approvalId, stepId: req.stepId, prompt: shownPrompt, since: requestedAt, resolve: (d: ApprovalDecision) => finish(d) })
      syncAwaiting(state)
      persist?.()
      sessionEvents.emit({
        type: "workflow:approval-requested",
        runId: state.run.runId,
        approvalId,
        stepId: req.stepId,
        prompt: shownPrompt,
        approvers: [...req.approvers],
        ...(req.artifacts !== undefined ? { artifacts: [...req.artifacts] } : {}),
        requestedAt,
        ts: requestedAt,
      })
      const expire = (): void => {
        finish({ approved: false, who: "timeout" }, "timeout")
        if (req.onTimeout !== "cancel" || signal.aborted) return
        state.cancelled = true
        state.abort?.abort()
        state.eventLog?.append({ type: "run.cancelled", data: {} })
      }
      if (req.timeoutMs !== undefined) timer = setTimeout(expire, req.timeoutMs)
      signal.addEventListener("abort", onAbort, { once: true })
      // What the rules say is read after the step is parked (the step is visible and answerable by its owner meanwhile). A delegate is
      // told to retry until the reading ends, and an error never approves: the request is then for the owner alone.
      const target = workflowTarget(req.workflowId, req.stepId)
      const openRequest = (open?: Parameters<NonNullable<typeof requests>["open"]>[0]["open"]): void => {
        try {
          requests?.open({
            runId: state.run.runId,
            approvalId,
            workflowId: req.workflowId,
            stepId: req.stepId,
            prompt: req.prompt,
            approvers: req.approvers,
            ...(req.artifacts !== undefined ? { artifacts: req.artifacts } : {}),
            ...(req.card !== undefined ? { card: req.card } : {}),
            requester,
            ...(open !== undefined ? { open } : {}),
            // The request was answered: the run takes it, once, as the same answer the tool door would give.
            decide: decision => {
              const entry = pending.get(approvalId)
              if (!entry) return false
              entry.resolve(decision)
              return true
            },
          })
        } catch { /* no request: the step stays parked for the tool door */ }
      }
      if (requests === undefined) return
      markRuledPermission(approvalId, { state: "checking" })
      void Promise.resolve().then(() => requests.ruling({ workflowId: req.workflowId, stepId: req.stepId, runId: state.run.runId, ...("sessionId" in requester ? { sessionId: requester.sessionId } : {}) }))
        .catch((): StepRuling => ({ kind: "unreadable" }))
        .then(ruling => {
          if (!pending.has(approvalId)) return forgetRuledPermission(approvalId)
          switch (ruling.kind) {
            case "allow":
              return finish({ approved: true, who: "rule", note: `allowed by rule ${ruling.rule}` })
            case "refuse":
              return finish({ approved: false, who: "rule", note: ruling.message })
            case "ask":
              // An `ask` that names nobody is for the owner alone.
              markRuledPermission(approvalId, ruling.open.facts.responders !== undefined
                ? { state: "ruled", responders: ruling.open.facts.responders, target, ...(ruling.rule !== undefined ? { rule: ruling.rule } : {}) }
                : { state: "unknown" })
              return openRequest(ruling.open)
            case "owner":
            case "unreadable":
              markRuledPermission(approvalId, { state: "unknown" })
              return openRequest()
            default:
              forgetRuledPermission(approvalId)
              return openRequest()
          }
        })
        .catch(() => undefined)
    })
}
