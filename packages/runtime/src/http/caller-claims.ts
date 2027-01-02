/**
 * The caller identity a request declares, and the two names only the daemon may
 * use.
 *
 * A request names its caller in one of three carriers: the `?callerSessionId=`
 * query (PR 7 / Gap 7), a `/caller/<id>` segment on a mount URL, and the header
 * twin (`CALLER_SESSION_ID_HEADER`, sessions.ts). The query is the historical
 * carrier, but a URL query is fragile: a client (or an intermediary) that
 * rebuilds the mount URL drops it, and the session goes anonymous to the
 * gateway: no `message_parent` (it cannot identify its caller), and no
 * auto-parent for the spawns it makes (they land as depth-0 orphans). The
 * header travels with the request whatever the client does to the URL, so the
 * identity is read from whichever carrier survived. The QUERY WINS when both
 * are present (it is the form the trust checks already read), and the header is
 * honoured on the same trust footing as a query claim (loopback socket or a
 * valid daemon bearer; see `externalClaimTrusted` in http-server.ts).
 *
 * Two of the names a caller could write there belong to the daemon alone:
 * `owner-opening:<account>` and `app-link:<account>` are what it derives, server
 * side, for the page an owner opens from a messaging client and for an app link
 * (`apps/imported-link-gate.ts`, `http/routes/owner-call.ts`). Both name the
 * owner, so a request that presents one is claiming an identity it cannot have,
 * and `http-server.ts` refuses it before any route reads the claim.
 */

import type { IncomingHttpHeaders } from "node:http"

import { CALLER_SESSION_ID_HEADER } from "../sessions/env.js"
import { callerSessionIdFromMcpPath } from "../spawn/session-spawn/mcp-mounts.js"

/** The prefixes the daemon mints for itself, and never reads back from a caller. */
export const RESERVED_CALLER_NAME_PREFIXES = ["owner-opening:", "app-link:"] as const

/** Which of the three carriers a claim came from. */
export type CallerClaimCarrier = "query" | "path" | "header"

export interface CallerClaim {
  readonly carrier: CallerClaimCarrier
  readonly name: string
}

/** Does this name fall in a prefix the daemon reserves for itself? Matched
 *  case-insensitively and after the surrounding blank, since a header value or
 *  a decoded query segment can carry both. */
export function isReservedCallerName(name: string): boolean {
  const lowered = name.trim().toLowerCase()
  return RESERVED_CALLER_NAME_PREFIXES.some(prefix => lowered.startsWith(prefix))
}

/** `?callerSessionId=`, as raw as the request wrote it. */
export function parseCallerSessionIdQuery(url: string): string | undefined {
  const qIdx = url.indexOf("?")
  if (qIdx === -1) return undefined
  return parseCallerSessionIdIn(url.slice(qIdx + 1))
}

/** The `callerSessionId` value of one query string (no leading `?`). */
export function parseCallerSessionIdIn(query: string): string | undefined {
  const raw = new URLSearchParams(query).get("callerSessionId")
  return raw && raw.length > 0 ? raw : undefined
}

/** `CALLER_SESSION_ID_HEADER`, trimmed and charset-checked: a value too odd to
 *  be a session id is not a claim at all. */
export function parseCallerSessionIdHeader(req: { headers: IncomingHttpHeaders }): string | undefined {
  const raw = req.headers[CALLER_SESSION_ID_HEADER]
  const value = Array.isArray(raw) ? raw[0] : raw
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed || !/^[A-Za-z0-9._:-]{1,128}$/.test(trimmed)) return undefined
  return trimmed
}

/** Every name this request declares, whatever carrier carried it: the query,
 *  the `/caller/<id>` path segment, the header. Empty for a caller that claims
 *  nothing. */
export function declaredCallerClaims(req: { url?: string; headers: IncomingHttpHeaders }): CallerClaim[] {
  const url = req.url ?? ""
  const claims: CallerClaim[] = []
  const query = parseCallerSessionIdQuery(url)
  if (query !== undefined) claims.push({ carrier: "query", name: query })
  const path = callerSessionIdFromMcpPath(url)
  if (path !== undefined) claims.push({ carrier: "path", name: path })
  const header = parseCallerSessionIdHeader(req)
  if (header !== undefined) claims.push({ carrier: "header", name: header })
  return claims
}

/** The first name this request declares that belongs to the daemon, if any. */
export function reservedCallerClaim(req: { url?: string; headers: IncomingHttpHeaders }): CallerClaim | undefined {
  return declaredCallerClaims(req).find(claim => isReservedCallerName(claim.name))
}
