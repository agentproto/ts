/**
 * The operator's side of a rules change: read the request at the terminal, and answer it there.
 *
 *   GET  /approvals/rules/request/<id>            what the request asks, whole, and the hash of it
 *   POST /approvals/rules/request/<id>/decision   { decision: "approve" | "deny", hash }
 *
 * Both need the operator's own proof (`CallerProof.kind === "operator"`). Refused: an anonymous call (even where anonymous callers are served as the operator), a session
 * (even a proved one), an app call, a paired device, a link, a claimed call, any request that carries an `Origin`, and any host but the local one (no proof is valid elsewhere).
 * An approval needs the hash the command showed: the request must still be the one it displayed. The answer goes through the engine like every other (same checks on the
 * seal and the copy, same journal, same `applyRulesChange`); the first answer wins, and a request already answered says so.
 */

import type { IncomingMessage, ServerResponse } from "node:http"

import { readBoundedJson } from "../../http/http-request-body.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { APP_CALL_TOKEN_HEADER } from "../app-calls/tokens.js"
import type { ApprovalsEngine } from "../engine.js"
import { errorStatus } from "../error-status.js"
import { ApprovalError, ApprovalNotPendingError } from "../types.js"
import { OPERATOR_TERMINAL_CHANNEL } from "./engine-glue.js"
import { RULES_CHANGE_KIND } from "./kind.js"
import { mintTerminalMark } from "./terminal-mark.js"

export const RULES_REQUEST_PATH = /^\/approvals\/rules\/request\/([^/]+)(\/decision)?$/

const send = (res: ServerResponse, status: number, body: unknown): true => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
  return true
}
const refuse = (res: ServerResponse, status: number, error: string, message: string): true => send(res, status, { error, message })

export async function handleRulesRequest(req: IncomingMessage, res: ServerResponse, path: string, engine: ApprovalsEngine): Promise<boolean> {
  const m = RULES_REQUEST_PATH.exec(path)
  if (m === null) return false
  res.setHeader("cache-control", "no-store")
  const decide = m[2] !== undefined
  if (req.method !== (decide ? "POST" : "GET")) return refuse(res, 405, "method_not_allowed", decide ? "an answer is given with POST" : "a request is read with GET")
  if (req.headers[APP_CALL_TOKEN_HEADER] !== undefined) return refuse(res, 403, "forbidden_app_caller", "an app call is not the operator")
  if (req.headers.origin !== undefined) return refuse(res, 403, "forbidden_origin", "a rules change is answered by the operator's command, not by a page")
  // The operator's proof is bound to the body of the request, so it can be judged only once the whole body was read: until then `currentCallerProof()` says
  // `invalid` for a proof that is in fact good. A caller whose proof is neither the operator's nor an operator proof still to be checked is refused at once,
  // with no byte of its body read (asking early is harmless: nothing is remembered while the body is incomplete).
  const early = currentCallerProof()
  if (early?.kind !== "operator" && !(early?.kind === "invalid" && early.of === "operator-proof")) return refuse(res, 403, "operator_proof_required", "a rules change is read and answered with the operator's proof")
  // An answer's body is a few bytes at most. It is read, then the proof is judged, and nothing of the body is looked at (a body too large or unreadable included) before it is the operator's.
  const raw = decide ? await readBoundedJson(req, 4_096).then(b => ({ body: b as unknown }), () => ({ body: undefined as unknown })) : undefined
  if (currentCallerProof()?.kind !== "operator") return refuse(res, 403, "operator_proof_required", "a rules change is read and answered with the operator's proof")
  // The id is read after the proof; one that cannot be read names nothing. The request is fetched last, so that the hash is compared with it as it is now.
  let id: string
  try { id = decodeURIComponent(m[1] ?? "") } catch { return refuse(res, 404, "not_found", "no such rules change") }
  const record = engine.get(id)
  if (record === undefined || record.kind !== RULES_CHANGE_KIND) return refuse(res, 404, "not_found", "no such rules change")
  if (!decide) {
    return send(res, 200, {
      ok: true, id: record.id, status: record.status, title: record.title, preview: record.preview, payloadHash: record.payloadHash,
      ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
      ...(record.rulesOutcome !== undefined ? { outcome: record.rulesOutcome } : {}),
    })
  }
  const body = raw?.body
  const given = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined
  const decision = given?.decision
  if (decision !== "approve" && decision !== "deny") return refuse(res, 400, "invalid_decision", 'body.decision must be "approve" or "deny"')
  // An approval is for what was displayed: the hash the command shows is the one of the request as it is now.
  if (decision === "approve" && given?.hash !== record.payloadHash) return refuse(res, 409, "hash_mismatch", "the request is not the one that was displayed: read it again before answering")
  try {
    const decided = await engine.decideByChannel(id, decision, OPERATOR_TERMINAL_CHANNEL, {
      ipAddress: req.socket.remoteAddress ?? "unknown",
      userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "unknown",
      terminal: mintTerminalMark(),
      ...(decision === "approve" ? { fullView: true as const } : {}),
    })
    return send(res, 200, { ok: true, id: decided.id, status: decided.status, ...(decided.rulesOutcome !== undefined ? { outcome: decided.rulesOutcome } : {}) })
  } catch (err) {
    if (err instanceof ApprovalNotPendingError) return refuse(res, 409, "not_pending", err.message)
    if (err instanceof ApprovalError) return refuse(res, errorStatus(err.code), err.code, err.message)
    return refuse(res, 400, "invalid_decision", err instanceof Error ? err.message : String(err))
  }
}
