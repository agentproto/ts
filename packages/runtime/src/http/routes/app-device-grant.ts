/**
 * `POST /apps/<id>/device-grant/request|exchange|revoke` (`apps/device-grant/service.ts`), and the one place a request
 * carrying an unusable device token is refused.
 *
 * The routes answer only a request the edge let through on the app's OWN host (`http/edge.ts`: direct loopback, POST,
 * `Origin` of that host): the app and the origin are the edge's, never the body's. On the usual host, for an app that is
 * not served on its own origin, or through a tunnel, they answer 403 `device_grant_app_not_isolated` and change nothing.
 *
 * `refuseUnusableDeviceToken` runs for EVERY request right after the edge, before any route and before `/mcp`: a request
 * that carries the device header and is not, by `callerProof`, an `app-device` caller of the app it is addressed to is
 * refused with 403 `device_token_refused`. It never falls back to an anonymous call or to another credential. A VALID token
 * is refused too on the routes that act (`tool-call`, `link-auth`, `external-blob`), with 403
 * `device_token_not_supported_here`: they do not name this caller yet.
 */

import type { IncomingMessage, ServerResponse } from "node:http"

import { requestAppOf } from "../../apps/device-grant/request-app.js"
import type { DeviceGrantRefusal, DeviceGrantService } from "../../apps/device-grant/service.js"
import { APP_DEVICE_HEADER, sharedDeviceGrants } from "../../apps/device-grant/shared.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { readBoundedJson } from "../http-request-body.js"
import { edgeVetted } from "../edge.js"

const ROUTE = /^\/apps\/(.+)\/device-grant\/(request|exchange|revoke)$/
const BODY_LIMIT = 8 * 1024
/** The routes through which a page acts with the app's tools or links: closed to a device token, valid or not, for now. */
const ACTING_ROUTE = /^\/apps\/.+\/(tool-call|link-auth|external-blob)(\/|$)/

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}
const refused = (res: ServerResponse, r: DeviceGrantRefusal): void => send(res, r.status, { error: r.error, message: r.message })

/** True when the request was a device-grant route and was answered. */
export async function handleAppDeviceGrant(req: IncomingMessage, res: ServerResponse, path: string, service: DeviceGrantService | undefined): Promise<boolean> {
  const m = ROUTE.exec(path)
  if (!m) return false
  if (req.method !== "POST") {
    send(res, 405, { error: "method_not_allowed", message: "a device-grant route is called with POST" })
    return true
  }
  // Only a request the edge let through to this app's own host: the app and the origin are the edge's.
  const appId = requestAppOf(req)
  const origin = req.headers.origin
  if (!edgeVetted(req) || appId === undefined || typeof origin !== "string") {
    send(res, 403, { error: "device_grant_app_not_isolated", message: "a device grant exists only for an app served on its own origin, asked from that origin" })
    return true
  }
  if (service === undefined) {
    send(res, 503, { error: "device_grants_unavailable", message: "device grants are not available on this daemon" })
    return true
  }
  let body: unknown
  try {
    body = await readBoundedJson(req, BODY_LIMIT)
  } catch {
    send(res, 400, { error: "bad_request", message: "the body must be a JSON object" })
    return true
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    send(res, 400, { error: "bad_request", message: "the body must be a JSON object" })
    return true
  }
  const fields = body as Record<string, unknown>
  const step = m[2]
  if (step === "request") {
    const out = service.request({ appId, origin, publicKey: fields.publicKey, label: fields.label })
    if (!out.ok) refused(res, out)
    else send(res, 202, { requestId: out.requestId, deviceShort: out.deviceShort, durationMs: out.durationMs, expiresAt: out.expiresAt })
    return true
  }
  if (step === "exchange") {
    const out = service.exchange({ appId, origin, body: fields })
    if (!out.ok) refused(res, out)
    else send(res, 200, { token: out.token, header: APP_DEVICE_HEADER, expiresAt: out.expiresAt, grantId: out.grantId, grantExpiresAt: out.grantExpiresAt })
    return true
  }
  const out = service.revoke({ appId, origin, body: fields })
  if (!out.ok) refused(res, out)
  else send(res, 200, { revoked: true, grantId: out.grantId })
  return true
}

/**
 * Refuse a request that carries the device header and is not a valid `app-device` caller of the app it is addressed to
 * (unknown, expired or revoked token, a token of another app, a header on another host, with another credential, or on
 * `/mcp`). True when it answered. Called once, for every request, right after the edge.
 */
export function refuseUnusableDeviceToken(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.headers[APP_DEVICE_HEADER] === undefined) return false
  const proof = currentCallerProof()
  const appId = requestAppOf(req)
  if (proof?.kind === "app-device" && appId !== undefined && proof.appId === appId) {
    // A valid token does not act through the app's tools yet: the tool routes do not know this caller and would read it
    // as the operator. Refused, and nothing is called, until they name it.
    if (!ACTING_ROUTE.test((req.url ?? "").split("?")[0] ?? "")) return false
    sharedDeviceGrants()?.noteTokenRefused(appId, "device_token_not_supported_here")
    send(res, 403, { error: "device_token_not_supported_here", message: "a device token cannot call this route yet" })
    return true
  }
  sharedDeviceGrants()?.noteTokenRefused(appId)
  send(res, 403, { error: "device_token_refused", message: "the device token of this request is not valid here: ask for a new one" })
  return true
}
