/**
 * The listener of the phone-connect door: one HTTP server on a port of its own,
 * bound to the loopback interface, that serves the trial page and nothing else.
 *
 * - The port is chosen by this machine and is never a port of the daemon.
 * - A request is answered only when its `Host` is exactly the public host the
 *   door was given. `Host` is not an identity (anyone can send any value): it
 *   narrows what the port answers, it proves no one. Until a public host is set
 *   (and after it is cleared) every request is a 404.
 * - Every route that is not listed is a 404, whatever the method. The listener
 *   holds no reference to the daemon and forwards nothing to it, so the daemon
 *   is out of reach through this port even when the daemon accepts calls
 *   without a token in some local modes.
 * - Whether the door is still open is asked at every request, not left to a
 *   timer: a timer runs late after a pause of the machine.
 * - A global request ceiling answers 429. Only requests for the public host count.
 * - While the door opens it answers one more path, drawn for that opening: how the
 *   door checks that its public address really leads here.
 */

import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

import { pageCsp } from "./test-page.js"

export interface GateListenerOptions {
  /** Ports of the daemon (and anything else that must never be the door's). The listener refuses them. */
  readonly daemonPorts: readonly number[]
  /** Renders the page for one response. `nonce` goes on the page's scripts and styles. */
  readonly renderPage: (nonce: string) => string
  /** Whether the page loads Telegram's client library (it goes in the CSP). Default true. */
  readonly telegramScript?: boolean
  /** Asked at every request: false = the page is a 404. Default: always true. */
  readonly isLive?: () => boolean
  /** Requests answered per minute, all callers together. Default 240. */
  readonly maxRequestsPerMinute?: number
  /** A port to ask for. Default: any free one. */
  readonly port?: number
  readonly now?: () => number
}

export interface GateListener {
  readonly port: number
  /** The exact public host to answer (`host`, no port, no scheme), or null to answer nothing. */
  setPublicHost(host: string | null): void
  /** The one path to answer, on the public host, before the door is open. Null = none. */
  setChallenge(challenge: GateChallenge | null): void
  close(): Promise<void>
}

/** A random path and the random answer that only this listener knows. */
export interface GateChallenge {
  readonly path: string
  readonly answer: string
}

/** The only routes: the page. */
export const GATE_ROUTES: readonly string[] = ["/"]

export async function startGateListener(opts: GateListenerOptions): Promise<GateListener> {
  const now = opts.now ?? Date.now
  const limit = opts.maxRequestsPerMinute ?? 240
  const refused = new Set(opts.daemonPorts)
  if (opts.port !== undefined && refused.has(opts.port)) throw new Error("phone-connect: the door cannot use a port of the daemon")
  let publicHost: string | null = null
  let challenge: GateChallenge | null = null
  let windowStart = now()
  let inWindow = 0

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const host = req.headers.host
    if (publicHost === null || host === undefined || host.toLowerCase() !== publicHost) return reply(res, 404, "not_found")
    if (challenge !== null && req.method === "GET" && req.url === challenge.path) {
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store", connection: "close" })
      res.end(challenge.answer)
      return
    }
    if (opts.isLive && !opts.isLive()) return reply(res, 404, "not_found")
    const t = now()
    if (t - windowStart >= 60_000) {
      windowStart = t
      inWindow = 0
    }
    if (++inWindow > limit) return reply(res, 429, "rate_limited")
    const url = req.url ?? ""
    if (!url.startsWith("/")) return reply(res, 404, "not_found")
    const path = url.split("?", 1)[0]!
    if (!GATE_ROUTES.includes(path)) return reply(res, 404, "not_found")
    if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, "method_not_allowed", { allow: "GET, HEAD" })
    const nonce = randomBytes(16).toString("base64url")
    const html = opts.renderPage(nonce)
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": pageCsp(nonce, opts.telegramScript !== false),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      connection: "close",
    })
    res.end(req.method === "HEAD" ? undefined : html)
  }

  const server: Server = createServer(handle)
  server.on("upgrade", (_req, socket) => socket.destroy())
  server.on("connect", (_req, socket) => socket.destroy())
  server.on("clientError", (_err, socket) => socket.destroy())

  const listen = (port: number): Promise<number> =>
    new Promise<number>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject)
        resolve((server.address() as AddressInfo).port)
      })
    })

  let port = await listen(opts.port ?? 0)
  for (let tries = 0; refused.has(port) && tries < 5; tries++) {
    await new Promise<void>(r => server.close(() => r()))
    port = await listen(0)
  }
  if (refused.has(port)) {
    await new Promise<void>(r => server.close(() => r()))
    throw new Error("phone-connect: could not find a port other than the daemon's")
  }
  server.unref()

  let closing: Promise<void> | undefined
  return {
    port,
    setPublicHost(host) {
      publicHost = host === null ? null : host.toLowerCase()
    },
    setChallenge(c) {
      challenge = c
    },
    close: () =>
      (closing ??= new Promise<void>(resolve => {
        publicHost = null
        challenge = null
        server.close(() => resolve())
        server.closeAllConnections()
      })),
  }
}

function reply(res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close", ...headers })
  res.end(JSON.stringify({ error }))
}
