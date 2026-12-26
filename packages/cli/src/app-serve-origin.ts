/**
 * Which pages may call the `/__agentproto/*` bridge of `agentproto app serve`.
 *
 * The bridge forwards tool calls and takes uploads, and a browser sends any web page's request to a
 * local address. So the bridge answers only its own pages:
 *
 *   - no `Origin`: accepted (a script, curl), unless the browser says `Sec-Fetch-Site: cross-site`;
 *   - an `Origin` that is the address being served (same host and port as the `Host` header), or a
 *     loopback origin (a dev server on another local port), or one named with `--allow-origin`
 *     (or the origin of `AGENTPROTO_PUBLIC_URL`): accepted;
 *   - any other `Origin`, `null` included: refused with 403 before the body is read;
 *   - listening on loopback, a `Host` that is not loopback (and not a declared origin's host) is refused,
 *     so a name pointed at 127.0.0.1 does not turn another site into "the served address".
 *
 * CORS headers are sent only to an accepted origin, never `*`.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { isLoopbackHost } from "./app-serve-auth.js"

/** The routes the policy guards. */
export const BRIDGE_PREFIX = "/__agentproto/"

export interface BridgeOriginPolicy {
  /** The address the server listens on (`--host`, default 127.0.0.1). */
  readonly listenHost: string
  /** Exact origins (`scheme://host[:port]`) accepted besides the served address and loopback. */
  readonly allowOrigins: readonly string[]
}

export const DEFAULT_BRIDGE_POLICY: BridgeOriginPolicy = { listenHost: "127.0.0.1", allowOrigins: [] }

/**
 * Normalise `--allow-origin` values (and the public URL) to exact origins.
 * Only `http(s)://host[:port]` is accepted: no `*`, no `null`, no path. Returns the error text on a bad value.
 */
export function parseAllowOrigins(values: readonly string[]): { origins: string[] } | { error: string } {
  const origins: string[] = []
  for (const raw of values) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return { error: `--allow-origin '${raw}' is not an origin (use https://host[:port])` }
    }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") {
      return { error: `--allow-origin '${raw}' must be an http or https origin` }
    }
    if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
      return { error: `--allow-origin '${raw}' must be an origin without a path` }
    }
    if (!origins.includes(url.origin)) origins.push(url.origin)
  }
  return { origins }
}

/** The origin of `AGENTPROTO_PUBLIC_URL` (set by the host for an exposed service), when it is one. */
export function publicUrlOrigin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.AGENTPROTO_PUBLIC_URL?.trim()
  if (!raw) return undefined
  const parsed = parseAllowOrigins([raw])
  return "origins" in parsed ? parsed.origins[0] : undefined
}

function hostHeader(req: IncomingMessage): string | undefined {
  const h = req.headers.host
  return typeof h === "string" && h.length > 0 ? h.toLowerCase() : undefined
}

/** Hostname of a `Host` header value (`name`, `name:port`, `[::1]:port`). */
function hostnameOf(hostValue: string): string {
  const v = hostValue.trim().toLowerCase()
  if (v.startsWith("[")) return v.slice(0, v.indexOf("]") + 1)
  const i = v.lastIndexOf(":")
  return i === -1 ? v : v.slice(0, i)
}

export type BridgeVerdict = { ok: true; origin?: string } | { ok: false; reason: string }

/**
 * Judge one request to a guarded route (or its preflight). Pure: reads headers only.
 * `origin` is set on an accepted verdict when the request carried one: the only value CORS may echo.
 */
export function judgeBridgeRequest(req: IncomingMessage, policy: BridgeOriginPolicy): BridgeVerdict {
  const host = hostHeader(req)
  const declaredHosts = new Set(policy.allowOrigins.map(o => new URL(o).host.toLowerCase()))
  if (isLoopbackHost(policy.listenHost)) {
    if (host === undefined) return { ok: false, reason: "no Host header" }
    if (!isLoopbackHost(hostnameOf(host)) && !declaredHosts.has(host)) {
      return { ok: false, reason: "Host is not a loopback address" }
    }
  }
  const origin = req.headers.origin
  if (origin === undefined) {
    const site = req.headers["sec-fetch-site"]
    if (site === "cross-site") return { ok: false, reason: "cross-site request without Origin" }
    return { ok: true }
  }
  if (typeof origin !== "string" || origin === "null") return { ok: false, reason: "opaque Origin" }
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return { ok: false, reason: "malformed Origin" }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "Origin scheme" }
  const normalized = url.origin
  if (policy.allowOrigins.includes(normalized)) return { ok: true, origin: normalized }
  if (isLoopbackHost(url.hostname)) return { ok: true, origin: normalized }
  if (host !== undefined && url.host.toLowerCase() === host) return { ok: true, origin: normalized }
  return { ok: false, reason: "Origin is not one of this server's pages" }
}

/** CORS headers for an accepted origin only (and `Vary: Origin` always, so a cache never mixes the answers). */
export function applyBridgeCors(req: IncomingMessage, res: ServerResponse, origin: string | undefined): void {
  res.setHeader("Vary", "Origin")
  if (origin === undefined) return
  res.setHeader("Access-Control-Allow-Origin", origin)
  res.setHeader("Access-Control-Allow-Headers", req.headers["access-control-request-headers"] ?? "content-type")
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
}

/**
 * The gate every request of `app serve` passes first. Returns true when the request was answered here
 * (preflight, or a 403 sent before any body is read); false to carry on with the routes.
 */
export function gateBridge(
  req: IncomingMessage,
  res: ServerResponse,
  policy: BridgeOriginPolicy,
): boolean {
  const urlPath = (req.url ?? "/").split("?")[0] ?? "/"
  const guarded = urlPath.startsWith(BRIDGE_PREFIX)
  const verdict = judgeBridgeRequest(req, policy)
  if (guarded && !verdict.ok) {
    res.setHeader("Vary", "Origin")
    res.writeHead(403, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "origin_not_allowed", message: "this bridge answers only its own pages" }))
    return true
  }
  // Pages and assets are not refused here, but only an accepted origin gets CORS headers.
  applyBridgeCors(req, res, verdict.ok ? verdict.origin : undefined)
  if (req.method === "OPTIONS") {
    res.writeHead(204)
    res.end()
    return true
  }
  return false
}
