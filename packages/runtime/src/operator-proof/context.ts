/**
 * The caller proof of the request being served, carried to the tool handlers
 * that run under it (`/mcp` handlers are far from the HTTP layer).
 */

import { AsyncLocalStorage } from "node:async_hooks"
import type { IncomingMessage } from "node:http"

import { callerProof, type CallerProof } from "./caller.js"
import { sharedOperatorCredentialStore } from "./credential.js"
import { OPERATOR_CREDENTIAL_HEADER } from "./client.js"
import { isLoopbackDirect } from "./loopback.js"
import { countCallerProof } from "./counts.js"
import { SESSION_TOKEN_HEADER, verifySessionToken } from "../sessions/credentials.js"
import { CALLER_SESSION_ID_HEADER } from "../sessions/env.js"
import { callerSessionIdFromMcpPath } from "../spawn/session-spawn/mcp-mounts.js"

const storage = new AsyncLocalStorage<CallerProof>()

const first = (v: string | string[] | undefined): string | undefined => {
  const value = (Array.isArray(v) ? v[0] : v)?.trim()
  return value ? value : undefined
}

/** The claim a request makes about who calls: query, `/mcp/caller/<id>` path, or header. */
function claimOf(req: IncomingMessage): string | undefined {
  const url = req.url ?? ""
  const q = url.indexOf("?")
  const fromQuery = q === -1 ? undefined : (new URLSearchParams(url.slice(q + 1)).get("callerSessionId") ?? undefined)
  return fromQuery || callerSessionIdFromMcpPath(url) || first(req.headers[CALLER_SESSION_ID_HEADER])
}

/** Who is calling on this request. Reads headers only; touches neither the request nor the response. */
export function callerProofOfRequest(req: IncomingMessage): CallerProof {
  return callerProof({
    operatorCredential: first(req.headers[OPERATOR_CREDENTIAL_HEADER]),
    loopbackDirect: isLoopbackDirect(req),
    verifyOperatorCredential: p => sharedOperatorCredentialStore().verify(p),
    sessionToken: first(req.headers[SESSION_TOKEN_HEADER]),
    claimedSessionId: claimOf(req),
    verifySessionToken: t => verifySessionToken(t),
  })
}

/** Run `fn` with the proof of `req` available to {@link currentCallerProof}. */
export function runWithRequestProof<T>(req: IncomingMessage, fn: () => T): T {
  const proof = callerProofOfRequest(req)
  countCallerProof(proof.kind)
  return storage.run(proof, fn)
}

/** The proof of the request this code runs under; undefined outside an HTTP request. */
export function currentCallerProof(): CallerProof | undefined {
  return storage.getStore()
}
