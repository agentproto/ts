/** Loopback test shared by the HTTP server and the caller-proof module. */

import type { IncomingMessage } from "node:http"

/**
 * Request headers whose mere presence proves a proxy/tunnel forwarded the
 * request — so a loopback socket carrying any of them did NOT originate on
 * this machine and must not get the loopback auth bypass (`isLoopback`).
 * Cloudflared sets X-Forwarded-For; other proxies set X-Real-IP / Forwarded /
 * CF-* even when they strip XFF, so the bypass keys on the whole family.
 */
export const PROXY_FORWARDING_HEADERS: readonly string[] = [
  "x-forwarded-for",
  "forwarded",
  "x-real-ip",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "cf-connecting-ip",
  "cf-ray",
  "via",
]

/** A loopback socket with no proxy header: the request started on this machine. */
export function isLoopbackDirect(req: Pick<IncomingMessage, "socket" | "headers">): boolean {
  const addr = req.socket?.remoteAddress ?? ""
  if (addr !== "127.0.0.1" && addr !== "::1" && addr !== "::ffff:127.0.0.1") return false
  return !PROXY_FORWARDING_HEADERS.some(h => req.headers[h] !== undefined)
}
