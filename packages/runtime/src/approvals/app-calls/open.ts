/**
 * `POST /approvals` with a call token: the request of an app tool the daemon launched itself.
 *
 * The app, the tool's session and the app's declarations come from the token, never from the body; a body that
 * contradicts the token is refused, not corrected. What the token proves is written on the request: the app
 * (verified), its category and controls as the manifest declared them, and the session as the requester only
 * when the daemon proved that session when it launched the call. A session that was only declared is not made
 * the requester and cannot be woken: the request opens as an operator's, as before, and the answer says why.
 *
 * Without the header none of this runs and `POST /approvals` is exactly what it was.
 */

import type { IncomingMessage, ServerResponse } from "node:http"

import { isLoopbackDirect } from "../../operator-proof/loopback.js"
import type { ApprovalsEngine } from "../engine.js"
import type { ApprovalHostFacts } from "../classification.js"
import type { CallGate } from "../call-gate/gate.js"
import { installedCallGate } from "../call-gate/installed.js"
import { newOperationId } from "../request-intake/operation-id.js"
import { daemonOnlyFieldSupplied } from "../request-intake/caller-fields.js"
import { parseProducerTarget } from "../producer-target.js"
import { parseReach } from "../reach-option.js"
import type { ApprovalRequester } from "../types.js"
import { APP_CALL_MAX_REQUESTS, APP_CALL_TOKEN_HEADER, releaseRequestSlot, reserveRequestSlot, verifyCallToken, type AppCallGrant } from "./tokens.js"

export interface OpenAnswer {
  status: number
  body: Record<string, unknown>
}

const refuse = (status: number, error: string, message: string, extra: Record<string, unknown> = {}): OpenAnswer => ({ status, body: { error, message, ...extra } })
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const UNPROVED_SESSION = "the calling session was declared, not proved: the request opens as the operator's and wake was not applied"

/** Is the kind or target one the manifest names, as a category or as a control? */
function declaredIn(declared: NonNullable<AppCallGrant["declared"]>, keys: readonly string[]): boolean {
  return keys.some(k => Object.hasOwn(declared.categories ?? {}, k) || (declared.controls ?? []).includes(k))
}

/** The answer to a request opened with the call token `raw`. */
export async function openWithCallToken(raw: string | undefined, body: unknown, engine: ApprovalsEngine, gate: CallGate | undefined = installedCallGate()): Promise<OpenAnswer> {
  if (raw === undefined) return refuse(403, "app_call_token_required", "send the call token")
  const checked = verifyCallToken(raw)
  if (!checked.ok) return refuse(403, checked.code, checked.message)
  const { grant } = checked
  if (!isRecord(body) || !("payload" in body)) return refuse(400, "invalid_body", "body must include payload, kind and title")
  const forbidden = daemonOnlyFieldSupplied(body)
  if (forbidden !== undefined) return refuse(400, "field_not_allowed", `${forbidden} is written by the daemon; remove it from the request`)

  // What the token says wins; a body that says otherwise is refused.
  if (body.appId !== undefined && body.appId !== grant.appId) return refuse(403, "app_call_mismatch", "the call token belongs to another app")
  if (body.originSessionId !== undefined && body.originSessionId !== grant.sessionId) return refuse(403, "app_call_mismatch", "the call token belongs to another session")
  const proved = grant.sessionProved && grant.sessionId !== undefined
  const wake = body.wake
  const wakeAsked = wake !== undefined && wake !== false
  if (proved && wakeAsked) {
    // Only the session of the call may be woken, and a session requester wakes itself by default.
    const own = isRecord(wake) && Object.keys(wake).every(k => k === "sessionId") && wake.sessionId === grant.sessionId
    if (!own) return refuse(403, "app_call_mismatch", "wake may name only the session of this call")
  }
  const reach = parseReach(body.reach)
  if (!reach.ok) return refuse(400, "invalid_reach", 'reach must be false or { urgency: "now" | "normal" | "digest" }')

  // The target: this app's own, and declared when the manifest declares anything.
  const target = parseProducerTarget({ ...body, appId: grant.appId })
  if (!target.ok) return refuse(403, target.error, target.message)
  if (target.described !== undefined) return refuse(403, "app_call_out_of_scope", "a call token opens requests about its own app's targets only")
  if (typeof body.kind !== "string" || typeof body.title !== "string") return refuse(400, "invalid_body", "a request must include kind and title")
  if (grant.declared !== undefined && !declaredIn(grant.declared, [...(target.target !== undefined ? [target.target] : []), body.kind])) {
    return refuse(403, "app_call_undeclared", "the app's manifest declares neither this target nor this kind in approvals")
  }

  // The rules read now. A `deny` stops the request, unless a person lifted it for this very call.
  const looked = gate !== undefined && grant.gateCall !== undefined ? await gate.check({ ...grant.gateCall, peek: true }) : undefined
  if (looked?.kind === "refuse" && grant.approvalId === undefined) {
    return refuse(403, looked.refusal.code, looked.refusal.message, { ...(looked.refusal.rule !== undefined ? { rule: looked.refusal.rule } : {}) })
  }

  const operationId = newOperationId()
  const requester: ApprovalRequester = proved ? { sessionId: grant.sessionId! } : { operator: true }
  const facts: ApprovalHostFacts = {
    attested: true,
    source: { type: "app", id: grant.appId, verified: true },
    ...(looked?.kind === "ask" ? looked.open.facts : {}),
  }
  const ruleIds = looked?.kind === "ask" ? looked.open.intake.policyRuleIds : looked?.kind === "pass" ? looked.ruleIds : undefined
  // The place is taken before the request is opened and given back when it fails or finds an open one.
  if (!reserveRequestSlot(raw)) return refuse(429, "app_call_request_limit", `a call may open ${APP_CALL_MAX_REQUESTS} requests at most`)
  try {
    const record = engine.request(
      {
        kind: body.kind,
        title: body.title,
        preview: body.preview,
        payload: body.payload,
        ...(target.target ? { target: target.target } : {}),
        ...(target.category ? { declaredCategory: target.category } : {}),
        ...(typeof body.taskId === "string" ? { taskId: body.taskId } : {}),
        appId: grant.appId,
        ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
        ...(reach.reach !== undefined ? { reach: reach.reach } : {}),
        ...(grant.sessionId !== undefined ? { originSessionId: grant.sessionId } : {}),
        ...(proved && wake === false ? { wake: false as const } : {}),
        facts,
        intake: { operationId, reuse: true, ...(ruleIds !== undefined && ruleIds.length > 0 ? { policyRuleIds: ruleIds } : {}) },
      },
      requester,
    )
    // A repeat of an open request comes back with its own operation: it took no place.
    if (record.operationId !== operationId) releaseRequestSlot(raw)
    return {
      status: 201,
      body: {
        ...record,
        attestation: { app: "verified", session: proved ? { proved: true, id: grant.sessionId } : { proved: false, note: UNPROVED_SESSION } },
        ...(!proved && wakeAsked ? { wakeIgnored: { reason: "unproven_session", message: UNPROVED_SESSION } } : {}),
      },
    }
  } catch (err) {
    releaseRequestSlot(raw)
    return refuse(400, "request_failed", err instanceof Error ? err.message : String(err))
  }
}

/** The HTTP face of {@link openWithCallToken}: local requests only, always answers, returns `true` (handled). */
export async function handleAttestedOpen(req: IncomingMessage, res: ServerResponse, body: unknown, engine: ApprovalsEngine): Promise<boolean> {
  const send = (a: OpenAnswer): void => {
    res.writeHead(a.status, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify(a.body))
  }
  try {
    if (!isLoopbackDirect(req)) return send(refuse(403, "app_call_not_local", "a call token is served to local requests only")), true
    const header = req.headers[APP_CALL_TOKEN_HEADER]
    send(await openWithCallToken(typeof header === "string" ? header : undefined, body, engine))
  } catch {
    send(refuse(500, "request_failed", "the request could not be opened"))
  }
  return true
}
