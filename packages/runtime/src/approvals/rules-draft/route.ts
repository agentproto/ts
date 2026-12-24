import { createHash } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

import { edgeVettedPost, edgeVettedRead } from "../../http/edge.js"
import { readBoundedJson } from "../../http/http-request-body.js"
import type { ApprovalsEngine } from "../engine.js"
import { APP_CALL_TOKEN_HEADER } from "../app-calls/tokens.js"
import { rulesGrants, type RulesGrants } from "../rules-read/grants.js"
import { RULES_GRANT_CODE_HEADER, RULES_GRANT_HEADER } from "../rules-read/route.js"
import { panelService, type PanelRefusalCode, type PanelService } from "./panel.js"

export const RULES_DRAFT_PATH = "/approvals/rules/draft"
export const RULES_DRAFT_SEND_PATH = "/approvals/rules/draft/send"
export const RULES_DRAFT_CANCEL_PATH = "/approvals/rules/draft/cancel"
export const RULES_DRAFT_PATHS: readonly string[] = [RULES_DRAFT_PATH, RULES_DRAFT_SEND_PATH, RULES_DRAFT_CANCEL_PATH]

/** The most a gesture takes, as JSON text. */
const BODY_MAX = 16_384

const send = (res: ServerResponse, status: number, body: unknown): true => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
  return true
}
const refuse = (res: ServerResponse, status: number, error: string, message: string): true => send(res, status, { error, message })

const STATUS: Readonly<Record<string, number>> = {
  invalid_gesture: 400, no_such_rule: 400, invalid_rule: 400, block_too_large: 400,
  no_draft: 404, unknown: 404, not_open: 409,
  too_many_drafts: 429,
}
const statusOf = (code: PanelRefusalCode | string): number => STATUS[code] ?? 409

const headerText = (req: IncomingMessage, name: string): string | undefined => {
  const raw = req.headers[name]
  return Array.isArray(raw) ? raw.join(", ") : raw
}

/** Who a read grant is: a hash of the token the page holds, so a draft and a request belong to one grant and are unknown to every other. */
const readerOf = (token: string): string => createHash("sha256").update(token).digest("hex")

/**
 * The panel's calls on drafts: GET and POST `/approvals/rules/draft`, POST `.../send` and `.../cancel`. They are served on the panel's own host only (the edge marks
 * them), on the panel's read grant (never a code, never an operator's proof: none is valid there). NONE of them writes a rule: they prepare a draft, send it to be
 * confirmed elsewhere, cancel what this grant sent, and say where both stand.
 */
export async function handleRulesDraft(req: IncomingMessage, res: ServerResponse, path: string, engine: ApprovalsEngine, override?: { grants?: RulesGrants; service?: PanelService }): Promise<true> {
  res.setHeader("cache-control", "no-store")
  const get = path === RULES_DRAFT_PATH && req.method === "GET"
  const post = RULES_DRAFT_PATHS.includes(path) && req.method === "POST"
  if (!get && !post) return refuse(res, 405, "method_not_allowed", "a draft is read with GET and prepared, sent or cancelled with POST")
  if (!(get ? edgeVettedRead(req) : edgeVettedPost(req))) return refuse(res, 403, "panel_only", "drafts are prepared from the approvals panel only")
  if (req.headers[APP_CALL_TOKEN_HEADER] !== undefined) return refuse(res, 403, "forbidden_app_caller", "an app call has no draft")
  const token = headerText(req, RULES_GRANT_HEADER)
  if (headerText(req, RULES_GRANT_CODE_HEADER) !== undefined) return refuse(res, 400, "invalid_input", "a draft is called with the token, never with a code")
  if (token === undefined) return refuse(res, 403, "grant_required", "open the panel with the command to prepare a change")
  const verdict = (override?.grants ?? rulesGrants()).check(token)
  if (verdict !== "ok") return refuse(res, 403, verdict, "the grant is not valid any more: open the panel again with the command")
  const owner = readerOf(token)
  const service = override?.service ?? panelService(() => engine.homeDir)

  if (get) return send(res, 200, { ok: true, ...service.state(owner, engine) })
  if (path === RULES_DRAFT_PATH) {
    let body: unknown
    try {
      body = await readBoundedJson(req, BODY_MAX)
    } catch {
      return refuse(res, 413, "body_too_large", "a gesture is small")
    }
    const made = await service.create(owner, body)
    if (!made.ok) return refuse(res, statusOf(made.code), made.code, made.message)
    return send(res, 200, { ok: true, draft: made.draft })
  }
  const done = path === RULES_DRAFT_SEND_PATH ? await service.send(owner, engine) : await service.cancel(owner, engine)
  if (!done.ok) return refuse(res, statusOf(done.code), done.code, done.message)
  return send(res, 200, { ok: true, request: done.request })
}

