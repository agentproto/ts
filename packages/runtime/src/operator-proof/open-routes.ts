/**
 * The HTTP routes the proof gate never closes, each with the reason.
 *
 * Every other GET/HEAD route counts as `local_read` and every other write that
 * the route table does not name counts as `unclassified`: a route absent from
 * this list is covered, so a new route needs no change here to be closed. A
 * route is listed only when it proves its caller by its own means, or when it
 * serves nothing that is state. Keep the list short; `open-routes.test.ts`
 * pins it.
 */

import type { IncomingMessage } from "node:http"

import { appLinkSessionReadAuth, presentsAppLinkSession, SESSION_READ_RE } from "../apps/link-gate.js"
import { deviceMaySessionRead, deviceRoute } from "../devices/access-http.js"
import { extractDeviceToken } from "../devices/access.js"
import { isAppUiShellRequest } from "../http/http-app-ui.js"
import { CREDENTIAL_RELAY_PATH } from "../accounts/credential-relay.js"
import { PARENT_RELAY_PATH } from "../orchestration/parent-relay.js"

export interface OpenRoute {
  /** Short name shown by tests and by anyone reading the list. */
  id: string
  /** Why this route is not closed by the proof gate. */
  reason: string
  match(req: IncomingMessage, method: string, path: string): boolean
}

let linkKeyPath: string | undefined

/** The host's link-session key file, needed to recognise a link session on a read. */
export function configureOpenRoutes(opts: { appLinkKeyPath?: string | undefined }): void {
  linkKeyPath = opts.appLinkKeyPath
}

const APPROVAL_LINK_READ_RE = /^\/approvals\/[^/]+(?:\/attachments(?:\/[^/]+)?)?$/

export const OPEN_ROUTES: readonly OpenRoute[] = [
  { id: "health", reason: "public probe for uptime checks; returns no state beyond liveness", match: (_r, m, p) => m === "GET" && p === "/health" },
  { id: "app-ui-shell", reason: "static page shell and its flat asset files: no state; the phone link cannot carry a credential at load time", match: (_r, m, p) => isAppUiShellRequest(m, p) },
  { id: "inbound-endpoint", reason: "provider webhook: verified by the endpoint's own signature secret", match: (_r, _m, p) => /^\/inbound\/[^/]+$/.test(p) },
  { id: "device-pairing", reason: "pairing and device routes: an offer plus a human confirmation, or a device token, judged by the route", match: (_r, m, p) => deviceRoute(m, p) !== undefined },
  { id: "link-auth", reason: "link-token exchange: its credential is the link token and the signed identity in the body", match: (_r, m, p) => m === "POST" && /^\/apps\/(.+)\/link-auth$/.test(p) },
  { id: "parent-relay", reason: "per-session relay token, checked by the route", match: (_r, m, p) => m === "POST" && p === PARENT_RELAY_PATH },
  { id: "credential-relay", reason: "per-grant relay token, checked by the route", match: (_r, m, p) => m === "POST" && p === CREDENTIAL_RELAY_PATH },
  { id: "device-token-tool-call", reason: "an app tool call carrying a device token: grant, revocation and origin are judged by the route", match: (r, m, p) => m === "POST" && /^\/apps\/(.+)\/tool-call$/.test(p) && extractDeviceToken(r) !== undefined },
  { id: "device-token-session-read", reason: "a session read by a device whose grant allows it (judged by the route)", match: (r, m, p) => (m === "GET" || m === "HEAD") && SESSION_READ_RE.test(p) && extractDeviceToken(r) !== undefined && deviceMaySessionRead(r) },
  { id: "link-session-read", reason: "a link session reads its own session (the route compares the session id)", match: (r, m, p) => appLinkSessionReadAuth(r, p, m, linkKeyPath) !== undefined },
  { id: "link-session-approval-read", reason: "a link session reads one approval and its files (the approvals handler checks the approval id)", match: (r, m, p) => (m === "GET" || m === "HEAD") && APPROVAL_LINK_READ_RE.test(p) && presentsAppLinkSession(r, linkKeyPath) },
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
