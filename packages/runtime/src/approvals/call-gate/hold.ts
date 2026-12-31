/** A site that has no wait of its own (a daemon tool) opens the request a rule asked for and waits for the answer. */

import { maskedPreview } from "../masked-preview.js"
import { requestHumanApproval, type HumanApprovalEngine } from "../human-approval.js"
import type { ApprovalRequester } from "../types.js"
import type { GateCall, GateDecision } from "./types.js"

export type HoldEngine = HumanApprovalEngine & { consume(id: string, requester: ApprovalRequester, payload: unknown): unknown }

/** How long a card the host opens lives when its caller names no time. */
export const DEFAULT_CARD_TTL_MS = 10 * 60_000

export interface HoldOptions {
  timeoutMs?: number
  signal?: AbortSignal
  /** Stop waiting earlier than the card's expiry, leaving its decision available to the gate. */
  waitUntil?: number
  /** The caller rechecks its authority before consuming. */
  deferConsumption?: boolean
}

export type HoldResult = { allow: true; approvalId?: string } | { allow: false; reason: string; pending?: true }

export async function holdForApproval(
  engine: HoldEngine,
  call: GateCall,
  g: Extract<GateDecision, { kind: "ask" }>,
  opts: HoldOptions = {},
): Promise<HoldResult> {
  const label = call.target
  const requester: ApprovalRequester = call.sessionId ? { sessionId: call.sessionId } : call.unidentified ? { sessionId: call.unidentified } : { operator: true }
  const ttl = opts.timeoutMs ?? DEFAULT_CARD_TTL_MS
  const deadline = Date.now() + ttl + 1_000
  try {
    const outcome = await requestHumanApproval(engine, {
      kind: `tool:${call.target}`, target: call.target, title: `Approve ${label}`,
      facts: { attested: true, source: { type: "host", id: "daemon", verified: true }, control: "host", ...g.open.facts },
      intake: g.open.intake,
      card: { tool: { name: label }, args: call.presented ?? call.input ?? {} },
      preview: { target: label, args: maskedPreview(call.presented ?? call.input ?? {}), ...(call.pageOnly ? { presentation: "webview" } : {}) },
      payload: call.payload,
      expiresAt: new Date(Date.now() + ttl).toISOString(),
    }, requester, { deadline: Math.min(deadline, opts.waitUntil ?? deadline), leavePending: opts.waitUntil !== undefined, ...(opts.signal ? { signal: opts.signal } : {}) })
    if (outcome.outcome === "expired" && outcome.pending) {
      return { allow: false, pending: true, reason: "Approval is pending." }
    }
    if (outcome.outcome !== "decided") return { allow: false, reason: `${label}: no decision (${outcome.outcome}); nothing was run.` }
    if (outcome.status !== "approved") return { allow: false, reason: `${label} was ${outcome.status === "denied" ? "rejected" : outcome.status}; nothing was run.` }
    if (opts.deferConsumption) return { allow: true, approvalId: outcome.id }
    engine.consume(outcome.id, requester, call.payload)
    return { allow: true }
  } catch (err) {
    return { allow: false, reason: `${label}: approval could not be used (${err instanceof Error ? err.message : String(err)}); nothing was run.` }
  }
}
