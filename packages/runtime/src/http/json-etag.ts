import type { IncomingMessage, ServerResponse } from "node:http"
import { ifNoneMatchHits, strongEtag } from "../apps/ui-delivery.js"
import { sendJsonNegotiated } from "./http-session-streams.js"

export interface SendJsonWithEtagOptions {
  /** Response status for a non-304 response. Defaults to 200. */
  status?: number
  /** Extra response headers, e.g. `cache-control`. */
  headers?: Record<string, string>
  /**
   * Value the ETag digest is computed over when it must ignore volatile fields
   * in `body` (for example an `ageMs` that changes every millisecond). The
   * response itself still serializes `body` unchanged.
   */
  etagBody?: unknown
  /**
   * Emit a weak validator (`W/"..."`) when `etagBody` makes the tag cover a
   * semantic equivalent whose response bytes can still differ (e.g. `ageMs`).
   * Only weak validators may validate byte-different representations per
   * RFC 9110 §8.8.1.
   */
  weak?: boolean
}

function varyWithAcceptEncoding(
  prior: string | number | string[] | undefined,
): string {
  const priorVary = Array.isArray(prior) ? prior.join(", ") : prior === undefined ? "" : String(prior)
  return /(^|,)\s*accept-encoding\s*(,|$)/i.test(priorVary)
    ? priorVary
    : priorVary
      ? `${priorVary}, accept-encoding`
      : "accept-encoding"
}

/**
 * Send a JSON read-route response with conditional-GET and compression
 * support: a strong ETag over the serialized body, a 304 with no body when
 * `if-none-match` matches, and br/gzip negotiation above 1 KB. Mirrors the
 * three calls `GET /sessions` makes (`strongEtag`, `ifNoneMatchHits`,
 * `sendJsonNegotiated`).
 *
 * A 304 saves bytes on the wire, not CPU: the caller has already built `body`
 * and this helper still hashes its serialized form.
 */
export async function sendJsonWithEtag(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  opts: SendJsonWithEtagOptions = {},
): Promise<void> {
  const serialized = JSON.stringify(body)
  const etagSource =
    opts.etagBody === undefined ? serialized : (JSON.stringify(opts.etagBody) ?? "undefined")
  const strong = strongEtag(etagSource)
  const etag = opts.weak ? `W/${strong}` : strong
  if (ifNoneMatchHits(req.headers["if-none-match"], etag)) {
    res.writeHead(304, {
      ...opts.headers,
      etag,
      "content-type": "application/json",
      vary: varyWithAcceptEncoding(res.getHeader("vary")),
    })
    res.end()
    return
  }
  await sendJsonNegotiated(req, res, opts.status ?? 200, body, {
    serialized,
    headers: { ...opts.headers, etag },
  })
}
