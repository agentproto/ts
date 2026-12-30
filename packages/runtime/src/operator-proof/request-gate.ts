/**
 * Refusal of a reserved act at the HTTP layer, before the route runs.
 *
 * The operator proof is bound to the request body, so a request that carries a
 * proof AND a body can only be judged once the whole body was received. For
 * those requests (and only when the act is, or may be, closed) the body chunks
 * the parser delivers are held here, not consumed: the route sees the same
 * stream, delivered in full and in order once the request is allowed. A
 * request that is refused never reaches its route. A request with no proof
 * (or no body) is judged at once.
 */

import { createHash } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

import type { ReservedAct } from "./acts.js"
import type { CallerProof } from "./caller.js"
import { namingRequest, refuseIf, type OperatorProofRequired } from "./decision.js"
import { peekRefusedActs, refusedActs } from "./policy.js"
import { EMPTY_BODY_SHA256 } from "./proof.js"

/**
 * The largest body held while waiting for its proof. The proof covers the whole
 * body, so a request that carries one has to be kept in memory until it can be
 * checked; a bigger body to a closed act is answered 413 (not counted as a
 * reserved-act call). It is a limit of this gate, not what any route accepts.
 */
export const MAX_HELD_BODY_BYTES = 32 * 1024 * 1024

export interface BodyTap {
  /** The body's SHA-256, once the body is complete. */
  digest(): string | undefined
  /** Resolves when the body is complete (or the request ended without one). */
  complete: Promise<void>
  /** Hand the held chunks to the route and stop holding. */
  release(): void
  /** True when a held body went over the cap. */
  overflowed(): boolean
}

/** Hash the body as the parser delivers it; hold it back when `hold`. Never consumes. */
export function tapBody(req: IncomingMessage, hold: boolean): BodyTap {
  const hasBody = req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) > 0
  if (!hasBody) return NO_BODY_TAP
  const hash = createHash("sha256")
  let digest: string | undefined
  let holding = hold
  let ended = false
  let bytes = 0
  let over = false
  const held: Array<[unknown, BufferEncoding | undefined]> = []
  let done!: () => void
  const complete = new Promise<void>(resolve => (done = resolve))
  const push = req.push.bind(req)
  req.push = (chunk, encoding) => {
    if (digest === undefined) {
      if (chunk === null) {
        digest = hash.digest("hex")
        done()
      } else hash.update(chunk as Uint8Array | string)
    }
    if (!holding) return push(chunk, encoding)
    if (chunk === null) ended = true
    else {
      bytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : (chunk as Uint8Array).byteLength
      if (bytes > MAX_HELD_BODY_BYTES) {
        over = true
        done()
      } else held.push([chunk, encoding])
    }
    return true
  }
  return {
    digest: () => digest,
    complete,
    overflowed: () => over,
    release() {
      if (!holding) return
      holding = false
      for (const [c, e] of held) push(c as never, e)
      if (ended) push(null)
      held.length = 0
    },
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return
  res.writeHead(status, { "content-type": "application/json", connection: "close" })
  res.end(JSON.stringify(body))
}

export const NO_BODY_TAP: BodyTap = { digest: () => EMPTY_BODY_SHA256, complete: Promise.resolve(), release() {}, overflowed: () => false }

export function sendRefusalError(res: ServerResponse): void {
  send(res, 500, { error: "internal_error" })
}

export function sendRefusal(res: ServerResponse, refusal: OperatorProofRequired): void {
  send(res, 403, refusal)
}

/**
 * Decide an HTTP request for `act`: true when it may go on to its route.
 * Writes the 403 itself when it may not. `proof` is evaluated after the body
 * was received. `tap` is the held body of the request, when it carries one.
 */
export async function admitHttpAct(
  act: ReservedAct,
  req: IncomingMessage,
  res: ServerResponse,
  proof: () => CallerProof,
  tap: BodyTap,
  presented: boolean,
  ownerOnly = false,
): Promise<boolean> {
  const refused = (await refusedActs()).has(act)
  if (!refused) {
    tap.release()
    return true
  }
  if (presented) await tap.complete
  if (tap.overflowed()) {
    send(res, 413, { error: "payload_too_large" })
    req.resume()
    return false
  }
  const refusal = refuseIf(act, proof(), ownerOnly)
  if (!refusal) {
    tap.release()
    return true
  }
  sendRefusal(res, namingRequest(refusal, /^\/approvals\/([^/?]+)\//.exec(req.url ?? "")?.[1]))
  req.resume()
  return false
}

/**
 * Hold a request that carries a proof until its body is complete, then let it
 * go on to its route (which judges the proof where it needs it). False when
 * the body went over the held limit: answered 413 here.
 */
export async function admitBodyForProof(req: IncomingMessage, res: ServerResponse, tap: BodyTap, presented: boolean): Promise<boolean> {
  if (presented) await tap.complete
  if (tap.overflowed()) {
    send(res, 413, { error: "payload_too_large" })
    req.resume()
    return false
  }
  tap.release()
  return true
}

/** Does this act need the gate (is it closed, or is the setting not known fresh)? */
export function maybeClosed(act: ReservedAct): boolean {
  const known = peekRefusedActs()
  return known === undefined || known.has(act)
}
