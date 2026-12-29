import type { IncomingMessage } from "node:http"
import { bearerFromHeader, bearerTokenMatches, type AuthOptions } from "./http-auth.js"

/** The `?token=` query value (used where browsers cannot set an Authorization header, e.g. SSE). */
export function tokenFromQuery(req: IncomingMessage): string | undefined {
  const urlStr = req.url ?? ""
  if (!urlStr.includes("?")) return undefined
  return new URLSearchParams(urlStr.slice(urlStr.indexOf("?") + 1)).get("token") ?? undefined
}

/** Header bearer or `?token=` matching the configured bearer (the same pair `tunnelBearerAllowed` accepts). */
export function presentsBearerToken(req: IncomingMessage, auth: AuthOptions): boolean {
  if (bearerTokenMatches(auth, bearerFromHeader(req.headers.authorization))) return true
  return bearerTokenMatches(auth, tokenFromQuery(req))
}

export interface HealthDetailDeps {
  presentsPerBootToken: (req: IncomingMessage) => boolean
  auth: AuthOptions
  isLoopback: (req: IncomingMessage) => boolean
  validateHost: (req: IncomingMessage) => boolean
  originAllowed: (origin: string) => boolean
}

/**
 * `/health` detail gate. Detail (workspace, PATH, pid, ...) needs either a
 * valid token (a foreign page cannot hold one, whatever its Origin/Host) or
 * positive proof that the request is local: loopback socket, loopback Host
 * (blocks DNS rebinding) and no foreign Origin (blocks a web page fetching
 * `http://127.0.0.1:<port>/health`). The bare socket address is not enough —
 * a browser tab also arrives over loopback.
 */
export function healthDetailAllowed(req: IncomingMessage, deps: HealthDetailDeps): boolean {
  if (deps.presentsPerBootToken(req)) return true
  if (deps.auth.mode === "bearer" && presentsBearerToken(req, deps.auth)) return true
  if (!deps.isLoopback(req) || !deps.validateHost(req)) return false
  const origin = req.headers.origin
  if (typeof origin === "string" && origin.length > 0 && !deps.originAllowed(origin)) return false
  return true
}
