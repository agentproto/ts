/**
 * The mechanics the human-approval call sites share: open the request, wait
 * in slices until the record leaves `pending`, and hand the outcome back.
 *
 * The outcome is the site's to interpret: this module words nothing, decides
 * nothing and consumes nothing. A site maps the terminal record to its own
 * wording (an app tool throws its own message; an imported tool answers
 * `{allow, reason}`), so both keep their exact errors and only stop
 * duplicating the wait loop.
 */

import type { ApprovalHostFacts } from "./classification.js"
import type { RequestIntake } from "./request-intake/admit.js"
import type { ReadableCardInput } from "./readable-card.js"
import type { ApprovalApprover, ApprovalRequester, ApprovalStatus } from "./types.js"

/** What a human-approval site opens: `card` asks the engine for the readable card. */
export interface HumanApprovalRequest { kind: string; target?: string; title: string; appId?: string; approver?: ApprovalApprover; facts?: ApprovalHostFacts; card?: Pick<ReadableCardInput, "tool" | "args">; preview: unknown; payload: unknown; expiresAt?: string; intake?: RequestIntake; wake?: false }

/** The engine surface the wait loop needs. Both call sites pass a superset. */
export interface HumanApprovalEngine {
  request(input: HumanApprovalRequest, requester: ApprovalRequester): { id: string; status: ApprovalStatus }
  wait(id: string, timeoutMs: number): Promise<{ id: string; status: ApprovalStatus } | undefined>
  consume(id: string, requester: ApprovalRequester, payload: unknown): unknown
  /** Arms the wake of a request that is still pending (a wait that stopped before the answer). */
  armWake?(id: string, sessionId: string): boolean
  /** Takes back a wake that an earlier, abandoned wait armed, because this wait now carries the answer. */
  disarmWake?(id: string, sessionId: string): boolean
  /** Reads a request back, to learn what a wait that stopped did not see. */
  get?(id: string): { id: string; status: ApprovalStatus } | undefined
}

/** One wait never blocks longer than this; the loop re-checks. */
export const WAIT_SLICE_MS = 30_000

/**
 * One wait: the terminal record reached a decision, or why the wait ended
 * without one. `expired` is the deadline passing, `cancelled` the caller's
 * own signal aborting the wait, `disappeared` the record vanishing from the
 * registry mid-wait.
 */
export type HumanApprovalOutcome =
  | { outcome: "decided"; status: ApprovalStatus; id: string }
  | { outcome: "expired"; pending?: true }
  | { outcome: "cancelled" }
  | { outcome: "disappeared" }

/**
 * Wait a human decision out, in slices.
 *
 * The shared wait of every human-approval call site: wait until the record
 * leaves `pending` or the deadline passes, then hand the outcome back. The
 * site words its own refusal and consumes on its own terms; this module
 * words nothing and decides nothing.
 */
export async function requestHumanApproval(
  engine: HumanApprovalEngine,
  input: HumanApprovalRequest,
  requester: ApprovalRequester,
  opts: { deadline: number; signal?: AbortSignal; waitSliceMs?: number; leavePending?: boolean },
): Promise<HumanApprovalOutcome> {
  // The caller waits here and learns the answer itself: no second message while it waits.
  const record = await engine.request({ ...input, wake: false }, requester)
  if ("sessionId" in requester) engine.disarmWake?.(record.id, requester.sessionId)
  let current = record
  // The wait ended and the request stays open: a late answer must reach the session that asked.
  // A retried waiting call that reuses a request an aborted wait armed takes that wake back above, so the
  // answer comes once; this stop arms it again.
  const stopped = (outcome: HumanApprovalOutcome): HumanApprovalOutcome => {
    if (opts.leavePending) {
      const status = engine.get?.(record.id)?.status
      if (outcome.outcome === "expired" && (!engine.get || status === "pending" || status === "approved")) return { outcome: "expired", pending: true }
      return outcome
    }
    if (!("sessionId" in requester)) return outcome
    if (engine.armWake?.(record.id, requester.sessionId) === false) {
      // Refused: the request is no longer pending (or was already armed). The answer may have fallen in the very
      // instant the wait stopped: read it back and hand the caller the real answer, not "expired".
      const now = engine.get?.(record.id)
      if (now && now.status !== "pending") return { outcome: "decided", status: now.status, id: now.id }
    }
    return outcome
  }
  while (current.status === "pending") {
    const remaining = opts.deadline - Date.now()
    if (remaining <= 0) return stopped({ outcome: "expired" })
    const waiting = engine.wait(record.id, Math.min(remaining, opts.waitSliceMs ?? WAIT_SLICE_MS))
    const next = opts.signal
      ? await new Promise<{ id: string; status: ApprovalStatus } | undefined>((resolve, reject) => {
          const signal = opts.signal!
          const cancelled = () => { signal.removeEventListener("abort", cancelled); reject(new Error("cancelled")) }
          if (signal.aborted) { cancelled(); return }
          signal.addEventListener("abort", cancelled, { once: true })
          waiting.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancelled))
        }).catch(() => undefined)
      : await waiting
    if (opts.signal?.aborted) return stopped({ outcome: "cancelled" })
    if (!next && opts.leavePending && remaining <= (opts.waitSliceMs ?? WAIT_SLICE_MS)) return stopped({ outcome: "expired" })
    if (!next) return stopped({ outcome: "disappeared" })
    current = next
  }
  return { outcome: "decided", status: current.status, id: current.id }
}
