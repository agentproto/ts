/**
 * The request a parked workflow approval step opens in the approvals engine.
 *
 * The step the run parked at and the request the engine holds for it are two doors to ONE answer. Whichever is
 * answered first wins; the other finds the step gone and closes without effect. A yes or a no on the request
 * resumes the run once, and the request is used up only after the run took the answer. Nothing is replayed: a request
 * left by a daemon that stopped describes a run that will not resume, so it is closed at start (`host-restart`),
 * never answered later.
 *
 * Without a rule this lot reads none: the request names the responders the step declares and says they are not enforced.
 */

import { workflowTarget } from "../../permissions/target-id.js"
import { maskedPreview } from "../masked-preview.js"
import { maskSecrets } from "../mask-secrets.js"
import type { ApprovalCancelOptions } from "../engine.js"
import { requestHumanApproval, type HumanApprovalEngine, type HumanApprovalRequest } from "../human-approval.js"
import type { GateOpen } from "../call-gate/types.js"
import { installedCallGate } from "../call-gate/installed.js"
import type { CallGate } from "../call-gate/gate.js"
import { rulingOf, type StepRuling } from "./ruling.js"
import { declaredCard, withDaemonFirst } from "./declared-card.js"
import type { ApprovalCardInput } from "@agentproto/workflow-runtime"
import type { ApprovalRecord, ApprovalRequester } from "../types.js"

/** What the requests need of the approvals engine. */
export interface WorkflowRequestsEngine extends HumanApprovalEngine {
  get(id: string): ApprovalRecord | undefined
  list(filter?: { status?: ApprovalRecord["status"] }): ApprovalRecord[]
  recordApplied(id: string, applied: "transmitted" | "not_applied", reason?: string): boolean
  cancel(id: string, requester: ApprovalRequester, opts?: ApprovalCancelOptions): Promise<ApprovalRecord>
}

export interface WorkflowRequestInput {
  runId: string
  /** The parked entry of the run (`wfappr_…`). */
  approvalId: string
  /** The workflow that CONTAINS the step, and the step. */
  workflowId: string
  stepId: string
  prompt: string
  approvers: readonly string[]
  artifacts?: readonly string[]
  /** The card the workflow's author declared for this step, values resolved. It adds to the prompt, never replaces it. */
  card?: ApprovalCardInput
  requester: ApprovalRequester
  /** What a rule said about this step (`ask`): its facts (responders, rule) and intake go into the request. */
  open?: GateOpen
  /** The request was answered: the run takes the decision (once). Returns whether the parked step was still there. */
  decide(decision: { approved: boolean; who: string; note?: string }): boolean
}

/** How a request ends without an answer of its own, as the daemon writes it. */
export type WorkflowRequestEnd = "answered_elsewhere" | "run_ended" | "timeout" | "host-restart"

export interface WorkflowRequests {
  /** Opens the request for a parked step. Never throws: the step stays parked for the other door when nothing could be opened. Returns the request id. */
  open(input: WorkflowRequestInput): string | undefined
  /** What the written rules say about a step, read now. Never throws. */
  ruling(step: { workflowId: string; stepId: string; runId: string; sessionId?: string }): Promise<StepRuling>
  /** The step was resolved by another door (the tool, the clock, the end of the run): the request closes without effect. */
  resolved(approvalId: string, how: Exclude<WorkflowRequestEnd, "host-restart">): void
  /** At start: requests left by a daemon that stopped are closed. Returns how many. */
  sweepLeftovers(): Promise<number>
}

export const WORKFLOW_REQUEST_KIND = "workflow-step"

interface Link {
  requestId: string
  /** The request as it was opened, payload included: the answer is consumed against exactly this, never against a recomputed one. */
  request: HumanApprovalRequest
  input: WorkflowRequestInput
  state: "open" | "deciding" | "done"
}

export function createWorkflowRequests(deps: { engine: WorkflowRequestsEngine; log?: (line: string) => void; /** The gate that reads the rules; defaults to the daemon's installed one. */ gate?: () => CallGate | undefined }): WorkflowRequests {
  const { engine } = deps
  const log = deps.log ?? ((line: string) => console.warn(line))
  const byApproval = new Map<string, Link>()

  const payloadOf = (i: WorkflowRequestInput) => ({ runId: i.runId, workflowId: i.workflowId, stepId: i.stepId, approvalId: i.approvalId })

  const inputOf = (i: WorkflowRequestInput): HumanApprovalRequest => {
    const target = workflowTarget(i.workflowId, i.stepId)
    // A declared card that cannot be built is not offered: the request opens with the card it always had.
    let author: ReturnType<typeof declaredCard>
    try { author = declaredCard(i.card) } catch (err) { author = undefined; log(`[workflow-request] the declared card of step ${i.stepId} could not be built (${err instanceof Error ? err.message : String(err)})`) }
    const declared = i.approvers.length > 0 ? i.approvers.join(", ") : "none declared"
    // A written `ask` rule names responders the engine and the tool door enforce; the step's own `approvers` stay declared only.
    const responders = i.open?.facts.responders
    const enforced = responders !== undefined && responders.length > 0
      ? responders.map(r => ("who" in r ? r.who : `all of ${r.all.join(" + ")}`)).join(" → ")
      : undefined
    const rule = i.open?.facts.policyRuleId
    // What a person reads of the step's text: spans that look like a credential are shown as `[redacted]`, in place, as everywhere else a card is read. The request is not bound to the prompt, only to the run and the step.
    const shownPrompt = maskSecrets(i.prompt)
    const daemonArgs: Record<string, string> = { prompt: shownPrompt, ...(enforced !== undefined ? { [`responders enforced${rule !== undefined ? ` (rule ${rule})` : ""}`]: enforced } : {}), "declared approvers (not enforced)": declared }
    return {
      kind: WORKFLOW_REQUEST_KIND, target, title: `Approve step ${i.stepId} of ${i.workflowId}`,
      facts: { attested: true, source: { type: "workflow", id: i.workflowId, verified: true }, control: "workflow", ...i.open?.facts },
      ...(i.open !== undefined ? { intake: i.open.intake } : {}),
      card: {
        tool: {
          name: `Step ${i.stepId}`,
          description: "The run waits for this answer. If the daemon restarts first, this request is closed and the run will not resume.",
          ...(author !== undefined ? { metadata: withDaemonFirst(author.tool.metadata, Object.keys(daemonArgs)) } : {}),
        },
        args: { ...daemonArgs, ...(author !== undefined ? author.args : {}), ...(i.artifacts && i.artifacts.length > 0 ? { artifacts: [...i.artifacts] } : {}) },
      },
      preview: { target, runId: i.runId, prompt: maskedPreview(shownPrompt), approvers: [...i.approvers], ...(enforced !== undefined ? { responders: enforced } : {}), note: `${enforced !== undefined ? "The responders of the rule are enforced; the declared approvers are not" : "Declared approvers are not enforced"}; the run will not resume after a daemon restart.` },
      // Without a declared card the payload is what it was; with one, the fingerprint of the whole card is pinned with it.
      payload: author !== undefined ? { ...payloadOf(i), cardDigest: author.digest } : payloadOf(i),
    }
  }

  const forget = (link: Link): void => { byApproval.delete(link.input.approvalId) }

  const close = async (link: Link, reason: WorkflowRequestEnd): Promise<void> => {
    try {
      const now = engine.get(link.requestId)
      if (now?.status === "pending") await engine.cancel(link.requestId, { operator: true }, { operatorOverride: true, reason })
      // A yes the run never took is not an approval anyone used: it is marked, so nothing can consume it later.
      else if (now?.status === "approved") engine.recordApplied(link.requestId, "not_applied", reason)
    } catch (err) {
      log(`[workflow-request] ${link.requestId} could not be closed (${err instanceof Error ? err.message : String(err)})`)
    }
  }

  async function watch(link: Link, record: ApprovalRecord): Promise<void> {
    const i = link.input
    // The request lasts as long as the engine lets any request last; the step has its own clock (`timeoutMs`).
    const tap: HumanApprovalEngine = { request: () => record, wait: (id, ms) => engine.wait(id, ms), consume: (id, who, payload) => engine.consume(id, who, payload), get: id => engine.get(id) }
    const outcome = await requestHumanApproval(tap, link.request, i.requester, { deadline: Number.POSITIVE_INFINITY })
    if (link.state !== "open") return
    if (outcome.outcome !== "decided" || (outcome.status !== "approved" && outcome.status !== "denied")) return void forget(link)
    link.state = "deciding"
    const fresh = engine.get(outcome.id)
    // The answer is for the step as it was: an approval that lapsed before it could be handed over is never applied; the step stays parked for the tool door.
    if (outcome.status === "approved" && (fresh === undefined || (fresh.expiresAt !== undefined && Date.parse(fresh.expiresAt) <= Date.now()))) {
      engine.recordApplied(outcome.id, "not_applied", "expired")
      link.state = "done"
      forget(link)
      return log(`[workflow-request] the approval for step ${i.stepId} lapsed before it could be handed to the run; the step stays parked`)
    }
    // Who decided is what the record attests: a delegated answer names its operator, so the ledger never writes it as a human's.
    const d = fresh?.decision
    const who = d?.by ?? d?.actorId ?? "owner"
    const taken = i.decide({ approved: outcome.status === "approved", who, ...(d?.reason !== undefined ? { note: d.reason } : {}) })
    link.state = "done"
    forget(link)
    // The record is used up only once the run took the answer. A step already answered elsewhere leaves it unused.
    if (!taken && outcome.status === "approved") engine.recordApplied(outcome.id, "not_applied", "answered_elsewhere")
    if (taken && outcome.status === "approved") {
      engine.recordApplied(outcome.id, "transmitted")
      try { engine.consume(outcome.id, i.requester, link.request.payload) } catch (err) {
        log(`[workflow-request] ${outcome.id} was taken by the run but could not be marked used (${err instanceof Error ? err.message : String(err)})`)
      }
    }
  }

  return {
    ruling: step => rulingOf((deps.gate ?? installedCallGate)(), step),
    open(i) {
      if (byApproval.has(i.approvalId)) return byApproval.get(i.approvalId)!.requestId
      let record: ApprovalRecord
      let request: HumanApprovalRequest
      try {
        request = inputOf(i)
        record = engine.request({ ...request, wake: false }, i.requester) as ApprovalRecord
      } catch (err) {
        log(`[workflow-request] no request could be opened for step ${i.stepId} (${err instanceof Error ? err.message : String(err)}); the step stays parked`)
        return undefined
      }
      const link: Link = { requestId: record.id, request, input: i, state: "open" }
      byApproval.set(i.approvalId, link)
      void watch(link, record).catch(err => {
        forget(link)
        log(`[workflow-request] ${record.id} stopped (${err instanceof Error ? err.message : String(err)})`)
      })
      return record.id
    },
    resolved(approvalId, how) {
      const link = byApproval.get(approvalId)
      if (!link || link.state !== "open") return
      link.state = "done"
      forget(link)
      void close(link, how)
    },
    async sweepLeftovers() {
      let closed = 0
      // Both lists are read before anything is awaited: a request this process opens meanwhile is never one of them.
      const pending = engine.list({ status: "pending" })
      const approved = engine.list({ status: "approved" })
      for (const r of pending) {
        if (r.kind !== WORKFLOW_REQUEST_KIND || r.control !== "workflow") continue
        await engine.cancel(r.id, { operator: true }, { operatorOverride: true, reason: "host-restart" }).then(() => closed++, () => undefined)
      }
      // An approval nobody got to hand to a run is never answered later either.
      for (const r of approved) {
        if (r.kind !== WORKFLOW_REQUEST_KIND || r.control !== "workflow" || r.applied !== undefined) continue
        if (engine.recordApplied(r.id, "not_applied", "host-restart")) closed++
      }
      return closed
    },
  }
}

/**
 * The same requests, built when the engine first exists. The runner is composed before the approvals engine, so the engine is
 * read through a getter that may not answer yet: the start-up sweep waits for it (a few ticks), and the first request opened
 * sweeps first.
 */
export function createLazyWorkflowRequests(getEngine: () => WorkflowRequestsEngine | undefined, log?: (line: string) => void, gate?: () => CallGate | undefined): WorkflowRequests {
  let real: WorkflowRequests | undefined
  let swept: Promise<number> | undefined
  const get = (): WorkflowRequests => {
    if (real === undefined) {
      // No engine yet: nothing is built and nothing is remembered, so the next try can still succeed.
      const engine = getEngine()
      if (engine === undefined) throw new ReferenceError("the approvals engine does not exist yet")
      real = createWorkflowRequests({ engine, ...(log ? { log } : {}), ...(gate ? { gate } : {}) })
    }
    return real
  }
  const sweep = (): Promise<number> => {
    if (swept === undefined) {
      const started = get().sweepLeftovers()
      swept = started
      // A sweep that failed is not kept as the answer: the next call tries again.
      started.catch(() => { if (swept === started) swept = undefined })
    }
    return swept
  }
  // The engine may be composed late (the composition root awaits other things first): try again, a little later each time, until it exists.
  const boot = (delayMs: number): void => {
    try { void sweep().catch(() => undefined) } catch {
      setTimeout(() => boot(Math.min(delayMs * 2, 5_000)), delayMs).unref()
    }
  }
  boot(25)
  const say = log ?? ((line: string) => console.warn(line))
  const hurt = (what: string, err: unknown): void => say(`[workflow-request] ${what} (${err instanceof Error ? err.message : String(err)})`)
  // Never throws: without an engine the step stays parked and is answered through the tool.
  return {
    open: i => {
      try { void sweep().catch(() => undefined); return get().open(i) } catch (err) { hurt(`no request could be opened for step ${i.stepId}; the step stays parked`, err); return undefined }
    },
    // The rules are read by the gate, which needs no engine: a deny still rejects, and a rule that cannot be read is never taken for no rule.
    ruling: step => rulingOf((gate ?? installedCallGate)(), step),
    resolved: (id, how) => {
      try { get().resolved(id, how) } catch (err) { hurt(`the request of ${id} could not be closed`, err) }
    },
    sweepLeftovers: async () => {
      try { return await sweep() } catch (err) { hurt("leftover requests could not be swept", err); return 0 }
    },
  }
}
