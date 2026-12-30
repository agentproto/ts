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

import type { IncomingMessage, ServerResponse } from "node:http"

import type { ReservedAct } from "./acts.js"
import { callerProof, type CallerProof } from "./caller.js"
import { OPERATOR_CREDENTIAL_HEADER } from "./client.js"
import { runWithProof, type ProofHandle } from "./context.js"
import { sharedOperatorCredentialStore } from "./credential.js"
import { countCallerProof, resolveRequestClaim } from "./counts.js"
import { httpReservedActOf, type HttpReservedRoute } from "./http-routes.js"
import { openRouteOf } from "./open-routes.js"
import { clientKindOf } from "./client-kind.js"
import { isLoopbackDirect } from "./loopback.js"
import { plausibleProof } from "./proof.js"
import { runWithReach } from "../apps/isolated/reach.js"
import { requestAppOf } from "../apps/device-grant/request-app.js"
import { APP_DEVICE_HEADER, sharedDeviceGrants } from "../apps/device-grant/shared.js"
import { observeReservedAct } from "./reserved-acts.js"
import { admitBodyForProof, admitHttpAct, maybeClosed, NO_BODY_TAP, sendRefusalError, tapBody, type BodyTap } from "./request-gate.js"
import { configureProofKindOf, originAsTokenClosed } from "./origin-acceptance.js"
import { refuseIf } from "./decision.js"
import { refusedActs } from "./policy.js"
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

/**
 * The route this request counts and may be refused under, or undefined. A
 * route that proves its caller by its own means (`open-routes.ts`) is never
 * closed: an open read is not counted at all, an open write is counted and
 * never refused.
 */
function routeOf(req: IncomingMessage, method: string, path: string, isMcp: boolean): HttpReservedRoute | undefined {
  if (isMcp) return path.startsWith("/mcp/imported/") ? { method, path: /./, label: `${method} /mcp/imported/:id`, act: "unclassified" } : undefined
  const route = httpReservedActOf(method, path)
  if (!route || route.proven) return route
  // The open list applies to reads and unclassified calls only: a reserved act of the route table is never opened by it.
  if ((route.act !== "local_read" && route.act !== "unclassified") || openRouteOf(req, method, path) === undefined) return route
  return route.act === "local_read" ? undefined : { ...route, proven: true }
}

const scoped = new WeakSet<IncomingMessage>()

/** The host verified an orchestrator scope token on this request: its proof is `scope`. */
export function markScopedRequest(req: IncomingMessage): void {
  scoped.add(req)
}

/**
 * The proof of `req`, evaluated when asked. `hold`: keep the body back until the gate released it (`request-gate.ts`).
 *
 * Everything that depends on the connection (the peer address, the port it
 * arrived on, the claim the daemon resolves from it) is captured here,
 * synchronously, when the request arrives: the connection can be closed by the
 * time the proof is asked for, and `req.socket` is then null. Nothing below
 * reads `req.socket` again.
 */
function proofHandle(req: IncomingMessage, hold = false): ProofHandle & { tap: BodyTap | undefined; presented: boolean } {
  const presented = first(req.headers[OPERATOR_CREDENTIAL_HEADER])
  const loopbackDirect = isLoopbackDirect(req)
  const bound = boundHost(req)
  const claim = claimOf(req)
  const sessionToken = first(req.headers[SESSION_TOKEN_HEADER])
  // Present means present: an empty header is still a device header, and it is refused, never read as no token.
  const deviceHeader = req.headers[APP_DEVICE_HEADER]
  const appDeviceToken = deviceHeader === undefined ? undefined : (Array.isArray(deviceHeader) ? (deviceHeader.length === 1 ? deviceHeader[0]! : "") : deviceHeader)
  const method = req.method ?? "GET"
  const target = req.url ?? "/"
  // A proof that cannot be valid (not a direct local request, wrong host or port, bad form, outside the window)
  // is judged at once: its body is neither hashed nor held, so no request makes the daemon keep a body for nothing.
  const doomed = presented !== undefined && (!loopbackDirect || bound === undefined || !plausibleProof(presented))
  const tap = presented === undefined || doomed ? undefined : tapBody(req, hold)
  const digest = tap?.digest
  let memo: CallerProof | undefined
  const client = clientKindOf(req)
  return {
    client,
    tap,
    presented: tap !== undefined,
    current() {
      if (memo) return memo
      if (scoped.has(req)) return (memo = { kind: "scope" })
      const bodyDone = digest === undefined || digest() !== undefined
      // The app a device token is judged against is the edge's, known once the edge ran (`apps/device-grant/request-app.ts`).
      const requestAppId = requestAppOf(req)
      const proof = callerProof({
        ...(presented !== undefined ? { operatorProof: presented } : {}),
        loopbackDirect,
        verifyOperatorProof: p => {
          const body = digest?.()
          if (!bound || body === undefined) return false
          const checked = sharedOperatorCredentialStore().checkProof(p, { method, host: bound.host, port: bound.port, target, bodySha256: body })
          return checked === undefined ? false : checked.kind === "operator" ? true : { paired: checked.origin }
        },
        ...(sessionToken !== undefined ? { sessionToken } : {}),
        ...(claim !== undefined ? { claimedSessionId: claim } : {}),
        verifySessionToken: t => verifySessionToken(t),
        ...(appDeviceToken !== undefined ? { appDeviceToken } : {}),
        ...(requestAppId !== undefined ? { requestAppId } : {}),
        verifyAppDeviceToken: t => sharedDeviceGrants()?.verifyToken(t),
      })
      // A device token is re-judged on each ask: its grant is read again (revoked or over stops it at once), and the app is known only after the edge.
      if (bodyDone && appDeviceToken === undefined) memo = proof
      return proof
    },
  }
}

const handles = new WeakMap<IncomingMessage, ProofHandle>()

/**
 * The caller proof of this request, for a gate that has to judge it where it is: the handle `withRequestProof` made (complete once the body was
 * received, which the gate guarantees when `originAsToken` is closed), else one made now (a WebSocket upgrade has no body).
 */
export function callerProofOfRequest(req: IncomingMessage): CallerProof {
  return (handles.get(req) ?? proofHandle(req)).current()
}

configureProofKindOf(req => callerProofOfRequest(req).kind)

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

/** Hold the body of a request that carries a proof until it is complete, then run it: the proof is judged by the gate that asks for it, once. */
function admitProofBody(req: IncomingMessage, res: ServerResponse, handle: ProofHandle & { tap: BodyTap | undefined; presented: boolean }, run: () => void): void {
  admitBodyForProof(req, res, handle.tap ?? NO_BODY_TAP, handle.presented)
    .then(allowed => (allowed ? run() : undefined))
    .catch(() => (res.headersSent ? undefined : sendRefusalError(res)))
}

/**
 * Wrap the request handler of the HTTP server: the proof is carried to
 * everything the request does by a scoped context (`run`, not a context set on
 * the connection), the reserved acts are counted (HTTP routes, once answered
 * with a non-error status; `/mcp` requests by proof), and an act the operator
 * closed (`defaults.identity.anonymousOperator`) is refused here, before its
 * route runs, with 403 `operator_proof_required` (`request-gate.ts`). `/mcp`
 * requests are judged per tool, where the tool is known. With no closed act,
 * every request goes to the handler exactly as it came.
 */
export function withRequestProof(handler: (req: IncomingMessage, res: ServerResponse) => void): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? ""
    const isMcp = path === "/mcp" || path.startsWith("/mcp/")
    const method = req.method ?? "GET"
    // `/mcp/imported/<id>` is a passthrough to an imported server: nothing judges a call there per tool, so the route is.
    const route = routeOf(req, method, path, isMcp)
    // No reserved HTTP route takes an orchestrator scope token: it is verified only in `handleOrchestratorMcp`, and
    // `/mcp/orchestrator` is a `/mcp` path, judged per tool after `markScopedRequest` and never by this gate
    // (pinned by `anonymous-refusal.test.ts`). So a scope never needs to be known before the gate.
    const ownChannel = route?.proven === true
    const gated = route !== undefined && !ownChannel && maybeClosed(route.act)
    // `defaults.identity.originAsToken` closed: a proof may stand in for the token, and it is bound to the body, so a request that carries one is held until its body is complete.
    const proofForToken = !isMcp && originAsTokenClosed()
    const handle = proofHandle(req, gated || proofForToken)
    handles.set(req, handle)
    const run = (): void => runWithProof(handle, () => runWithReach(req, () => handler(req, res)))
    if (isMcp && !route) {
      res.once("finish", () => safely(() => countCallerProof(handle.current().kind)))
      return run()
    }
    if (!route) return proofForToken && handle.presented ? admitProofBody(req, res, handle, run) : run()
    // Counted for every reserved route, a channel route (proven by its own channel, never refused here) included.
    let refused = false
    res.once("finish", () => safely(() => (!refused && res.statusCode < 400 ? observeReservedAct(route.act, handle.current(), route.label, handle.client) : undefined)))
    if (ownChannel || !gated) return proofForToken && handle.presented ? admitProofBody(req, res, handle, run) : run()
    // The gate cannot throw into the server: a failure of the gate (or of the route it let through) is a plain 500.
    // When a proof may stand in for the token too, the body is complete before anything is judged (a refused request never reaches its route, so letting its body go early is harmless).
    const bodyIn = proofForToken && handle.presented ? admitBodyForProof(req, res, handle.tap ?? NO_BODY_TAP, handle.presented) : Promise.resolve(true)
    bodyIn
      .then(inFull => (inFull ? admitHttpAct(route.act, req, res, () => handle.current(), handle.tap ?? NO_BODY_TAP, handle.presented, route.ownerOnly) : undefined))
      .then(allowed => {
        if (allowed === undefined) return undefined
        if (allowed) return run()
        refused = true
        // A body over the held limit was answered 413: no proof was judged, it is not a reserved-act call.
        if (!handle.tap?.overflowed()) safely(() => observeReservedAct(route.act, handle.current(), route.label, handle.client))
      })
      .catch(() => (res.headersSent ? undefined : sendRefusalError(res)))
  }
}

/**
 * Judge one terminal WebSocket upgrade (`/sessions/:id/pty`) before it is
 * accepted: the refusal to give, or undefined when it may go on. No body, so
 * the proof is complete at once.
 */
export async function admitUpgrade(req: IncomingMessage): Promise<{ message: string; act: ReservedAct } | undefined> {
  if (!(await refusedActs()).has("session_drive")) return undefined
  const refusal = refuseIf("session_drive", proofHandle(req).current())
  return refusal ? { message: refusal.message, act: refusal.act } : undefined
}

/**
 * Count one accepted terminal WebSocket upgrade (`/sessions/:id/pty`): that
 * connection can write into the terminal, like `POST /sessions/:id/terminal/input`.
 * Call once the upgrade is accepted, never for a refused one. Same proof
 * evaluation as an HTTP request.
 */
export function countAcceptedUpgrade(req: IncomingMessage): void {
  safely(() => observeReservedAct("session_drive", proofHandle(req).current(), "GET /sessions/:id/pty (upgrade)", clientKindOf(req)))
}
