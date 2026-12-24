import type { IncomingMessage, ServerResponse } from "node:http"

import { sendJsonWithEtag } from "../../http/json-etag.js"
import { APP_CALL_TOKEN_HEADER } from "../app-calls/tokens.js"
import type { ApprovalsEngine } from "../engine.js"
import { invalidApprovalFilter, parseApprovalFilter } from "../filter.js"
import type { SessionsRegistry } from "../../sessions/types.js"
import { installedHarnessRequests } from "../harness-requests/installed.js"
import { buildInbox, decodeInboxCursor, INBOX_DEFAULT_LIMIT, INBOX_MAX_LIMIT, type InboxSources } from "./inbox.js"

export const INBOX_PATH = "/approvals/inbox"

const refuse = (res: ServerResponse, status: number, error: string, message: string): true => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify({ error, message }))
  return true
}

/**
 * GET /approvals/inbox. Read like `GET /approvals` (same gate, upstream), plus: a call that carries an app call
 * token is refused. The token proves an app tool's call, not a session; nothing here says what such a call may read.
 */
export async function handleInbox(req: IncomingMessage, res: ServerResponse, engine: ApprovalsEngine, sources: InboxSources | undefined): Promise<true> {
  if (req.headers[APP_CALL_TOKEN_HEADER] !== undefined) return refuse(res, 403, "app_call_forbidden", "the list is not read with an app call token")
  if (!sources) return refuse(res, 404, "inbox_unavailable", "this daemon has no session registry to list held prompts from")
  const reqUrl = req.url ?? ""
  const qs = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
  const bad = invalidApprovalFilter(qs)
  if (bad) return refuse(res, 400, "invalid_filter", bad)
  const rawDecided = qs.get("decided")?.trim() ?? ""
  if (rawDecided !== "" && rawDecided !== "true") return refuse(res, 400, "invalid_filter", 'decided admits "true" only')
  const decided = rawDecided === "true"
  if (decided && (qs.get("status")?.trim() || qs.get("state")?.trim())) return refuse(res, 400, "invalid_filter", "decided cannot be combined with status or state")
  const rawLimit = qs.get("limit")
  const limit = rawLimit === null || rawLimit === "" ? INBOX_DEFAULT_LIMIT : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > INBOX_MAX_LIMIT) return refuse(res, 400, "invalid_filter", `limit must be a whole number from 1 to ${INBOX_MAX_LIMIT}`)
  const cursor = qs.get("cursor") || undefined
  if (cursor !== undefined && decodeInboxCursor(cursor) === undefined) return refuse(res, 400, "invalid_filter", "cursor is not one this list gave")
  const page = buildInbox({ ...sources, isOwner: sources.isOwner ?? ((c, a) => engine.isOwnerDecision(c, a)) }, f => engine.list(f), { filter: parseApprovalFilter(qs), ...(decided ? { decided: true } : {}), limit, ...(cursor ? { cursor } : {}) })
  await sendJsonWithEtag(req, res, page)
  return true
}

/** What the daemon wires into the approvals handler for the list: held prompts from the session registry, links from the harness requests. */
export const inboxAuthOf = (sessions: SessionsRegistry | undefined): { inbox?: InboxSources } =>
  sessions
    ? { inbox: { permissions: f => sessions.listPendingPermissions(f), linkedApprovalIds: subject => installedHarnessRequests()?.linkedApprovalIds(subject) ?? [] } }
    : {}
