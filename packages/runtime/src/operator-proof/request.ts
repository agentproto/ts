/**
 * Root of request handling for caller proof: builds the (lazy) proof of a
 * request, makes it available to everything the request does, and counts the
 * reserved acts reached through HTTP routes and `/mcp` requests.
 *
 * The proof is bound to the request body (`proof.ts`). The body is hashed as
 * it is buffered by the HTTP parser, without consuming it, so no handler sees
 * a different stream; the proof is evaluated when asked, which for a tool call
 * or at the end of a response is after the body was read. A body that was
 * never read cannot be checked: a proof for such a request is `invalid`.
 */

import { createHash } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

import { callerProof, type CallerProof } from "./caller.js"
import { OPERATOR_CREDENTIAL_HEADER } from "./client.js"
import { runWithProof, type ProofHandle } from "./context.js"
import { sharedOperatorCredentialStore } from "./credential.js"
import { countCallerProof, resolveRequestClaim } from "./counts.js"
import { httpReservedActOf } from "./http-routes.js"
import { isLoopbackDirect } from "./loopback.js"
import { EMPTY_BODY_SHA256 } from "./proof.js"
import { observeReservedAct } from "./reserved-acts.js"
import { SESSION_TOKEN_HEADER, verifySessionToken } from "../sessions/credentials.js"
import { CALLER_SESSION_ID_HEADER } from "../sessions/env.js"
import { callerSessionIdFromMcpPath } from "../spawn/session-spawn/mcp-mounts.js"

const first = (v: string | string[] | undefined): string | undefined => {
  const value = (Array.isArray(v) ? v[0] : v)?.trim()
  return value ? value : undefined
}

/** The claim a request makes about who calls: as the daemon resolves it, else query, `/mcp/caller/<id>` path, or header. */
function claimOf(req: IncomingMessage): string | undefined {
  // The daemon's own resolver when the host gave it (attested Claude header, Codex thread claims).
  const viaHost = resolveRequestClaim(req)
  if (viaHost.resolved) return viaHost.claim
  const url = req.url ?? ""
  const q = url.indexOf("?")
  const fromQuery = q === -1 ? undefined : (new URLSearchParams(url.slice(q + 1)).get("callerSessionId") ?? undefined)
  return fromQuery || callerSessionIdFromMcpPath(url) || first(req.headers[CALLER_SESSION_ID_HEADER])
}

/** Hash the body as the parser buffers it. Returns the digest once the body is complete. */
function tapBody(req: IncomingMessage): () => string | undefined {
  const hasBody = req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) > 0
  if (!hasBody) return () => EMPTY_BODY_SHA256
  const hash = createHash("sha256")
  let digest: string | undefined
  const push = req.push.bind(req)
  req.push = (chunk, encoding) => {
    if (digest === undefined) {
      if (chunk === null) digest = hash.digest("hex")
      else hash.update(chunk as Uint8Array | string)
    }
    return push(chunk, encoding)
  }
  return () => digest
}

/** `host:port` of the Host header, checked against the port this daemon listens on (not the header alone). */
function boundHost(req: IncomingMessage): { host: string; port: number } | undefined {
  const raw = first(req.headers.host)
  const localPort = req.socket?.localPort
  if (raw === undefined || localPort === undefined) return undefined
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(raw)
  if (!m) return undefined
  const host = m[1]!.replace(/^\[|\]$/g, "").toLowerCase()
  const port = m[2] === undefined ? 80 : Number(m[2])
  if (port !== localPort) return undefined
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return undefined
  return { host, port }
}

const scoped = new WeakSet<IncomingMessage>()

/** The host verified an orchestrator scope token on this request: its proof is `scope`. */
export function markScopedRequest(req: IncomingMessage): void {
  scoped.add(req)
}

/**
 * The proof of `req`, evaluated when asked. Everything that depends on the
 * connection (the peer address, the port it arrived on, the claim the daemon
 * resolves from it) is captured here, synchronously, when the request
 * arrives: the connection can be closed by the time the proof is asked for
 * (a response that finishes after the client left), and `req.socket` is then
 * null. Nothing below reads `req.socket` again.
 */
function proofHandle(req: IncomingMessage): ProofHandle {
  const presented = first(req.headers[OPERATOR_CREDENTIAL_HEADER])
  const loopbackDirect = isLoopbackDirect(req)
  const bound = boundHost(req)
  const claim = claimOf(req)
  const sessionToken = first(req.headers[SESSION_TOKEN_HEADER])
  const method = req.method ?? "GET"
  const target = req.url ?? "/"
  const digest = presented === undefined ? undefined : tapBody(req)
  let memo: CallerProof | undefined
  return {
    current() {
      if (memo) return memo
      if (scoped.has(req)) return (memo = { kind: "scope" })
      const bodyDone = digest === undefined || digest() !== undefined
      const proof = callerProof({
        ...(presented !== undefined ? { operatorProof: presented } : {}),
        loopbackDirect,
        verifyOperatorProof: p => {
          const body = digest?.()
          if (!bound || body === undefined) return false
          return sharedOperatorCredentialStore().verifyProof(p, { method, host: bound.host, port: bound.port, target, bodySha256: body })
        },
        ...(sessionToken !== undefined ? { sessionToken } : {}),
        ...(claim !== undefined ? { claimedSessionId: claim } : {}),
        verifySessionToken: t => verifySessionToken(t),
      })
      if (bodyDone) memo = proof
      return proof
    },
  }
}

let warnedCounting = false

/** Counting is observation: it never throws. A failure is logged once and the request goes on. */
function safely(fn: () => void): void {
  try {
    fn()
  } catch (err) {
    if (warnedCounting) return
    warnedCounting = true
    console.warn(`[identity] reserved-act counting failed once (${err instanceof Error ? err.constructor.name : "error"}); counting continues, requests are not affected`)
  }
}

/**
 * Wrap the request handler of the HTTP server: the proof is carried to
 * everything the request does by a scoped context (`run`, not a context set on
 * the connection), and the reserved acts are counted (HTTP routes, once
 * answered with a non-error status; `/mcp` requests by proof). Reads headers
 * only; it never answers, refuses or changes the request.
 */
export function withRequestProof(handler: (req: IncomingMessage, res: ServerResponse) => void): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const handle = proofHandle(req)
    const path = (req.url ?? "").split("?")[0] ?? ""
    if (path === "/mcp" || path.startsWith("/mcp/")) {
      res.once("finish", () => safely(() => countCallerProof(handle.current().kind)))
    } else {
      const route = httpReservedActOf(req.method ?? "GET", path)
      if (route) res.once("finish", () => safely(() => (res.statusCode < 400 ? observeReservedAct(route.act, handle.current(), route.label) : undefined)))
    }
    return runWithProof(handle, () => handler(req, res))
  }
}

/**
 * Count one accepted terminal WebSocket upgrade (`/sessions/:id/pty`): that
 * connection can write into the terminal, like `POST /sessions/:id/terminal/input`.
 * Call once the upgrade is accepted, never for a refused one. Same proof
 * evaluation as an HTTP request.
 */
export function countAcceptedUpgrade(req: IncomingMessage): void {
  safely(() => observeReservedAct("session_drive", proofHandle(req).current(), "GET /sessions/:id/pty (upgrade)"))
}
