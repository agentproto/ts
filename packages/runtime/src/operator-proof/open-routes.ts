/**
 * The HTTP routes the proof gate never closes, each with the reason.
 *
 * Every other GET/HEAD route counts as `local_read` and every other write that
 * the route table does not name counts as `unclassified`: a route absent from
 * this list is covered, so a new route needs no change here to be closed. A
 * route is listed only when it proves its caller by its own means, or when it
 * serves nothing that is state. Keep the list short; `local-reads-gateway.test.ts`
 * pins it. A route is never opened by its host or its `Origin` alone: where a
 * right is needed, the entry checks that the right is presented and valid.
 */

import type { IncomingMessage } from "node:http"

import { appIdAliases } from "@agentproto/apps"

import { RULES_GRANT_CODE_HEADER, RULES_GRANT_HEADER, RULES_PATH, RULES_PREVIEW_PATH } from "../approvals/rules-read/route.js"
import { rulesGrants } from "../approvals/rules-read/grants.js"
import { RULES_DRAFT_PATH, RULES_DRAFT_PATHS } from "../approvals/rules-draft/route.js"
import { APP_OPERATOR_HEADER, resolveAppOperator } from "../apps/app-operator.js"
import { appLinkApprovalRequest, appLinkSessionReadAuth, appLinkToolCallAuth, SESSION_READ_RE } from "../apps/link-gate.js"
import { deviceMaySessionRead, deviceRoute } from "../devices/access-http.js"
import { extractDeviceToken } from "../devices/access.js"
import { isAppUiShellRequest } from "../http/http-app-ui.js"
import { CREDENTIAL_RELAY_PATH } from "../accounts/credential-relay.js"
import { matchOwnerOpenRoute, OWNER_TOOL_CALL_RE } from "../http/owner-open-paths.js"
import { OWNER_KEY_HEADER } from "../apps/owner-opening/header.js"
import { PARENT_RELAY_PATH } from "../orchestration/parent-relay.js"

export interface OpenRoute {
  /** Short name shown by tests and by anyone reading the list. */
  id: string
  /** Why this route is not closed by the proof gate. */
  reason: string
  match(req: IncomingMessage, method: string, path: string): boolean
}

let linkKeyPath: string | undefined
let sandboxRequest: ((req: IncomingMessage) => boolean) | undefined
let ownerKeyLive: ((req: IncomingMessage, path: string) => boolean) | undefined

/** The host's link-session key file, and the probe that tells a request of the MCP App sandbox origins. */
export function configureOpenRoutes(opts: { appLinkKeyPath?: string | undefined; sandbox?: (req: IncomingMessage) => boolean; ownerKeyLive?: (req: IncomingMessage, path: string) => boolean }): void {
  linkKeyPath = opts.appLinkKeyPath
  ownerKeyLive = opts.ownerKeyLive
  sandboxRequest = opts.sandbox
}

const headerOf = (req: IncomingMessage, name: string): string | undefined => {
  const v = req.headers[name]
  return Array.isArray(v) ? v[0] : v
}

/** The approvals panel's read grant, presented and valid now: a live token, or (where `code` is allowed) a code that has not been spent. Spends nothing. */
function panelGrantValid(req: IncomingMessage, allowCode: boolean): boolean {
  const token = headerOf(req, RULES_GRANT_HEADER)
  if (token !== undefined) return rulesGrants().check(token) === "ok"
  const code = headerOf(req, RULES_GRANT_CODE_HEADER)
  return allowCode && code !== undefined && rulesGrants().codeUsable(code)
}

/** The ids that name the app a path names (the id in the path may be a renamed app's old one, which the route resolves); none when the id is not decodable. */
function appIdsOfPath(raw: string): string[] {
  try {
    return appIdAliases(decodeURIComponent(raw))
  } catch {
    return []
  }
}

/** Only a valid right for the app named in the path (or one of its names) opens it: the header alone, or the origin alone, never does. */
function appOperatorOf(r: IncomingMessage, p: string): boolean {
  const m = /^\/apps\/(.+)\/(?:operator-session|tool-call)$/.exec(p)
  if (!m) return false
  return appIdsOfPath(m[1]!).some(id => resolveAppOperator(id, r.headers[APP_OPERATOR_HEADER]) !== undefined)
}

/**
 * The paths the approvals panel declares on its own host (`OWN_ORIGIN_PANEL_READS`/`_POSTS`) that are NOT opened here, because their handler asks for no
 * grant: `GET /approvals/inbox` is judged by the edge (same origin) and the upstream approvals gate only.
 */
// Also closed on purpose: `/apps/:id/setup/steps/:stepId`. Its GET hands the single-use token to whoever asks, so that token does not prove the caller.
export const PANEL_PATHS_STAYING_CLOSED: readonly string[] = ["/approvals/inbox"]
export const PANEL_PATHS_OPENED_ON_GRANT: readonly string[] = [RULES_PATH, RULES_PREVIEW_PATH, RULES_DRAFT_PATH, ...RULES_DRAFT_PATHS]


/** The path is `/approvals/<id>` or its files, and the request's link session is the one that names exactly this id. */
function approvalOfLink(req: IncomingMessage, method: string, path: string): boolean {
  if (path === "/approvals/inbox" || path.startsWith("/approvals/rules")) return false
  const link = appLinkApprovalRequest(req, path, method, linkKeyPath)
  return link !== undefined && link.action !== "decide" && link.auth.claims.approvalId === link.approvalId
}

/** The app of `POST /apps/<id>/tool-call`, and a link session that is valid and bound to that very app. */
function toolCallOfLink(req: IncomingMessage, path: string): boolean {
  const m = /^\/apps\/(.+)\/tool-call$/.exec(path)
  if (!m?.[1]) return false
  return appIdsOfPath(m[1]).some(id => appLinkToolCallAuth(req, id, linkKeyPath) !== undefined)
}

export const OPEN_ROUTES: readonly OpenRoute[] = [
  { id: "health", reason: "public probe for uptime checks; returns no state beyond liveness", match: (_r, m, p) => m === "GET" && p === "/health" },
  { id: "app-ui-shell", reason: "static page shell and its flat asset files: no state; the phone link cannot carry a credential at load time", match: (_r, m, p) => isAppUiShellRequest(m, p) },
  { id: "inbound-endpoint", reason: "provider webhook: verified by the endpoint's own signature secret", match: (_r, _m, p) => /^\/inbound\/[^/]+$/.test(p) },
  { id: "device-pairing", reason: "pairing and device routes: an offer plus a human confirmation, or a device token, judged by the route", match: (_r, m, p) => deviceRoute(m, p) !== undefined },
  { id: "link-auth", reason: "link-token exchange: its credential is the link token and the signed identity in the body", match: (_r, m, p) => m === "POST" && /^\/apps\/(.+)\/link-auth$/.test(p) },
  { id: "device-grant", reason: "device-grant request, exchange and revoke: judged by the edge (own host, own Origin) and by the route: the owner's confirmation, or a signature by a key that holds a grant", match: (_r, m, p) => m === "POST" && /^\/apps\/(.+)\/device-grant\/(request|exchange|revoke)$/.test(p) },
  { id: "parent-relay", reason: "per-session relay token, checked by the route", match: (_r, m, p) => m === "POST" && p === PARENT_RELAY_PATH },
  { id: "credential-relay", reason: "per-grant relay token, checked by the route", match: (_r, m, p) => m === "POST" && p === CREDENTIAL_RELAY_PATH },
  { id: "device-token-tool-call", reason: "an app tool call carrying a device token: grant, revocation and origin are judged by the route", match: (r, m, p) => m === "POST" && /^\/apps\/(.+)\/tool-call$/.test(p) && extractDeviceToken(r) !== undefined },
  { id: "link-session-tool-call", reason: "an app tool call carrying a link session verified and bound to that very app (the route and the app's tool scope judge the call again)", match: (r, m, p) => m === "POST" && toolCallOfLink(r, p) },
  { id: "app-operator-right", reason: "an app session or tool call carrying the app operator right granted for that very app (the route also checks the same origin and that the session runs)", match: (r, m, p) => m === "POST" && appOperatorOf(r, p) },
  { id: "device-token-session-read", reason: "a session read by a device whose grant allows it (judged by the route)", match: (r, m, p) => (m === "GET" || m === "HEAD") && SESSION_READ_RE.test(p) && extractDeviceToken(r) !== undefined && deviceMaySessionRead(r) },
  { id: "link-session-read", reason: "a link session reads its own session (the route compares the session id)", match: (r, m, p) => appLinkSessionReadAuth(r, p, m, linkKeyPath) !== undefined },
  { id: "mcp-sandbox-origin", reason: "a request to an MCP App sandbox host, or carrying a sandbox Origin: answered by the sandbox handler or refused by the edge, never by a daemon route", match: (r) => sandboxRequest?.(r) === true },
  { id: "panel-grant-read", reason: "the approvals panel's own-host reads of the rules and drafts: their handlers (rules-read/route.ts, rules-draft/route.ts) require the panel's read grant, checked here as valid and unspent", match: (r, m, p) => (m === "GET" || m === "HEAD") && (p === RULES_PATH || p === RULES_PREVIEW_PATH || p === RULES_DRAFT_PATH) && panelGrantValid(r, p === RULES_PATH) },
  { id: "panel-grant-post", reason: "the approvals panel's draft calls: the handler (rules-draft/route.ts) requires the panel's read token, checked here as valid", match: (r, m, p) => m === "POST" && RULES_DRAFT_PATHS.includes(p) && panelGrantValid(r, false) },
  { id: "link-session-approval-read", reason: "a link session reads one approval, or its files, when the id asked for is the one the link names (the approvals handler checks it again); the inbox and the rules are not this route", match: (r, m, p) => (m === "GET" || m === "HEAD") && approvalOfLink(r, m === "HEAD" ? "GET" : m, p) },
  { id: "owner-opening-entry", reason: "the owner opening's entry page and its two POSTs: the page names no state and no secret; the POSTs check the same origin, the rate limit, a signed Telegram proof or a single-use code, and the owner list (routes/owner-opening.ts)", match: (_r, m, p) => matchOwnerOpenRoute(m, p) !== undefined },
  { id: "owner-key-tool-call", reason: "an app tool call carrying an owner session key that is live for that very app (the route checks the key and the owner's access again on every call, and decides what the call may run: a closed set of host tools, the app's own reads, and the small writes the app opens with `ui.remote.open`)", match: (r, m, p) => m === "POST" && OWNER_TOOL_CALL_RE.test(p) && typeof r.headers[OWNER_KEY_HEADER] === "string" && ownerKeyLive?.(r, p) === true },
]

/** The id of the open route this request is, when it is one. Never throws: a probe that fails leaves the route closed. */
export function openRouteOf(req: IncomingMessage, method: string, path: string): string | undefined {
  for (const route of OPEN_ROUTES) {
    try {
      if (route.match(req, method, path)) return route.id
    } catch {
      // a probe that cannot decide does not open the route
    }
  }
  return undefined
}
