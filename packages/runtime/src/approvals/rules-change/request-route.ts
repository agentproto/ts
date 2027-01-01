/**
 * The operator's way to open a rules proposal without an agent and without anything sealed yet:
 *
 *   POST /approvals/rules/request   { rules: <the whole block>, reason?: string }   ->   { id, payloadHash }
 *
 * It OPENS a request and nothing else: no rule is written, no seal, no configuration copy. The request is answered like any other
 * rules change (`confirm-route.ts`, `agentproto approvals confirm`), and only that answer writes.
 *
 * Same callers refused as on the confirmation route: anything but the operator's own proof (a session, even a proved one, an app,
 * a paired device, a link, an anonymous or claimed call, the daemon's bearer alone), any request with an `Origin`, and any host but the local one.
 * One request opened here is pending at a time.
 */

import type { IncomingMessage, ServerResponse } from "node:http"

import { readBoundedJson } from "../../http/http-request-body.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { APP_CALL_TOKEN_HEADER } from "../app-calls/tokens.js"
import type { ApprovalsEngine } from "../engine.js"
import { errorStatus } from "../error-status.js"
import { newOperationId } from "../request-intake/operation-id.js"
import { parseRulesBlock } from "../rules/parse.js"
import { readRulesSeal } from "../rules/seal.js"
import { ApprovalError } from "../types.js"
import { configPathOf, copyHashOf, readConfigCopy, sealedHash, type RulesChangePayload } from "./apply.js"
import { hiddenCharIn, hiddenCharInBlock } from "./hidden-chars.js"
import { RULES_CHANGE_KIND } from "./kind.js"
import { mintRulesChangeMark } from "./mark.js"
import { openingOf, rulesChangeRequest } from "./request.js"

export const RULES_OPEN_PATH = "/approvals/rules/request"

/** Who a request opened here says proposed it: one identity, so that only one is open at a time. */
export const OPERATOR_PROPOSER = "operator-request"

const BODY_MAX = 65_536
const REASON_MAX = 2_000

const send = (res: ServerResponse, status: number, body: unknown): true => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
  return true
}
const refuse = (res: ServerResponse, status: number, error: string, message: string): true => send(res, status, { error, message })
const noProof = (res: ServerResponse): true => refuse(res, 403, "operator_proof_required", "a rules change is proposed with the operator's proof")

export async function handleRulesOpen(req: IncomingMessage, res: ServerResponse, path: string, engine: ApprovalsEngine, deps: { configPath?: string } = {}): Promise<boolean> {
  if (path !== RULES_OPEN_PATH) return false
  res.setHeader("cache-control", "no-store")
  if (req.method !== "POST") return refuse(res, 405, "method_not_allowed", "a rules change is proposed with POST")
  if (req.headers[APP_CALL_TOKEN_HEADER] !== undefined) return refuse(res, 403, "forbidden_app_caller", "an app call is not the operator")
  if (req.headers.origin !== undefined) return refuse(res, 403, "forbidden_origin", "a rules change is proposed by the operator's command, not by a page")
  // As on the confirmation route: the proof is bound to the body, so it is judged once the body was read; nobody else's body is read at all.
  const early = currentCallerProof()
  if (early?.kind !== "operator" && !(early?.kind === "invalid" && early.of === "operator-proof")) return noProof(res)
  const read = await readBoundedJson(req, BODY_MAX).then(body => ({ body }), () => undefined)
  if (currentCallerProof()?.kind !== "operator") return noProof(res)
  if (read === undefined) return refuse(res, 413, "body_too_large", "the proposal is too large")

  const body = read.body
  if (typeof body !== "object" || body === null || Array.isArray(body)) return refuse(res, 400, "invalid_input", "the body is { rules, reason? }")
  const { rules, reason, ...more } = body as Record<string, unknown>
  if (Object.keys(more).length > 0 || (reason !== undefined && (typeof reason !== "string" || reason.length > REASON_MAX))) {
    return refuse(res, 400, "invalid_input", `the body is { rules, reason? }, with a reason of at most ${REASON_MAX} characters`)
  }
  const parsed = parseRulesBlock(rules)
  if (parsed.state !== "ok") return refuse(res, 400, "rules_unreadable", parsed.state === "unreadable" ? parsed.reason : "an empty block cannot be proposed")
  if (parsed.rules.rejected.length > 0) return refuse(res, 400, "rules_unreadable", parsed.rules.rejected.join("; "))
  const hidden = hiddenCharInBlock(rules) ?? (typeof reason === "string" ? hiddenCharIn(reason.replaceAll("\n", " ")) : undefined)
  if (hidden !== undefined) return refuse(res, 400, "hidden_character", `the proposal holds a character that does not show on a screen (${hidden})`)

  const dir = engine.homeDir
  const baseHash = sealedHash(dir)
  if (baseHash === "corrupt") return refuse(res, 409, "seal_corrupt", "the sealed rules cannot be read: look at them first")
  for (const open of engine.list({ status: "pending" })) {
    if (open.kind !== RULES_CHANGE_KIND) continue
    if ((engine.getPayload(open.id) as Partial<RulesChangePayload> | undefined)?.proposedBy === OPERATOR_PROPOSER) {
      return send(res, 409, { error: "proposal_open", message: `a proposal is already waiting: answer it with \`agentproto approvals confirm ${open.id}\` before making another`, approvalId: open.id })
    }
  }
  const copy = readConfigCopy(configPathOf(deps))
  if (copy.state === "unreadable") return refuse(res, 409, "config_unreadable", "the configuration cannot be read: nothing can be proposed until it can")
  const seal = readRulesSeal(dir)
  const built = rulesChangeRequest({
    block: rules, sealedBlock: seal.kind === "ok" ? seal.seal.block : undefined, baseHash, copy, copyHash: copyHashOf(copy), proposedBy: OPERATOR_PROPOSER,
    ...(typeof reason === "string" ? { reason, reasonBy: "the caller of the request route, not checked" } : {}),
  })
  try {
    const { record } = engine.openRequest(
      {
        ...openingOf(built),
        facts: { source: { type: "host", id: "approvals_propose", verified: true }, category: "authority", control: "host" },
        intake: { operationId: newOperationId(), personal: true },
        ruleChangeMark: mintRulesChangeMark(),
      },
      { operator: true },
    )
    return send(res, 200, { ok: true, id: record.id, payloadHash: record.payloadHash })
  } catch (err) {
    if (err instanceof ApprovalError) return refuse(res, errorStatus(err.code), err.code, err.message)
    return refuse(res, 500, "open_failed", err instanceof Error ? err.message : String(err))
  }
}
