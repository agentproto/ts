/**
 * Local HTTP dispatch for REACH connections.
 *
 *   POST /reach/connect               { kind, proof } -> { id, pairingCode, expiresAt, ... }
 *   GET  /reach/connect/:id           progress of a pairing or test session
 *   GET  /reach/connections           durable connections with storage and state
 *   POST /reach/connections/:id/test  start a test card, returns a progress id
 *
 * Every route is direct-loopback only, refuses foreign browser origins, and
 * requires the daemon bearer token when one is configured. Bodies are bounded
 * and errors use fixed strings or store recovery instructions. A token or proof never appears in a reply or
 * a log. The pairing code is returned once, in the POST /reach/connect reply.
 */

import { createHash, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

import type { ConnectErrorCode } from "@agentproto/reach"
import { isLoopbackDirect } from "../../operator-proof/loopback.js"
import type { ReachConnectOrchestrator } from "../../reach/connect/orchestrator.js"
import { ReachStoreLockedError } from "../../reach/connect/store.js"
import { readBoundedJson } from "../http-request-body.js"

export const REACH_CONNECT_BODY_LIMIT = 8192

export interface ReachRoutesDeps {
  orchestrator: ReachConnectOrchestrator
  token?: string
}

const ERROR_MESSAGES: Record<ConnectErrorCode, string> = {
  unknown_kind: "unknown connection kind",
  proof_refused: "the proof was refused",
  webhook_active: "this bot has an active webhook; remove it or use another bot",
  poll_conflict: "another reader is polling this bot; use a bot dedicated to one reader",
  network_error: "the provider could not be reached",
  bind_locked: "too many wrong codes; run the command again to get a new code",
  expired: "the pairing or test expired",
  secret_unreadable: "the saved secret could not be read",
  secret_write_failed: "the secret could not be saved",
  storage_unsupported: "no supported secret storage on this host",
  plaintext_storage_required:
    "this host has no encrypted secret store; plaintext storage must be accepted explicitly before a pairing code is generated",
  storage_changed: "secret storage changed after the pairing code was generated; run the command again",
  storage_cleanup_pending: "a previous secret could not be removed yet; retry later",
  store_locked: "the reach connection store is locked by another instance",
  store_failed: "the connection metadata could not be read or saved",
  send_failed: "the test card could not be sent",
  already_connected: "this bot is already connected",
  not_found: "not found",
  daemon_restarted: "the daemon restarted; the in-progress pairing or test expired",
  cancelled: "cancelled",
  internal_error: "internal error",
}

const ERROR_STATUS: Record<ConnectErrorCode, number> = {
  unknown_kind: 400,
  proof_refused: 400,
  webhook_active: 409,
  poll_conflict: 409,
  network_error: 502,
  bind_locked: 409,
  expired: 410,
  secret_unreadable: 409,
  secret_write_failed: 500,
  storage_unsupported: 501,
  plaintext_storage_required: 409,
  storage_changed: 409,
  storage_cleanup_pending: 409,
  store_locked: 409,
  store_failed: 500,
  send_failed: 502,
  already_connected: 409,
  not_found: 404,
  daemon_restarted: 409,
  cancelled: 409,
  internal_error: 500,
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

function bearerMatches(token: string, header: string | undefined): boolean {
  if (!header || !header.startsWith("Bearer ")) return false
  return timingSafeEqual(sha256(header.slice(7)), sha256(token))
}

function hostnameOfHostHeader(host: string): string {
  const lower = host.toLowerCase()
  if (lower.startsWith("[")) {
    const end = lower.indexOf("]")
    return end > 0 ? lower.slice(1, end) : ""
  }
  return lower.split(":")[0] ?? ""
}

function isLoopbackHostHeader(host: string | undefined): boolean {
  if (!host) return false
  const name = hostnameOfHostHeader(host)
  return name === "127.0.0.1" || name === "localhost" || name === "::1"
}

function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  if (typeof origin !== "string" || origin === "" || origin === "null") return false
  const host = req.headers.host
  if (!host || !isLoopbackHostHeader(host)) return false
  return origin.toLowerCase() === `http://${host.toLowerCase()}`
}

function hasBody(req: IncomingMessage): boolean {
  return req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) > 0
}

function isJsonContentType(req: IncomingMessage): boolean {
  const raw = req.headers["content-type"]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === "string" && value.split(";")[0]!.trim().toLowerCase() === "application/json"
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, status: number, error: ConnectErrorCode | "unauthorized" | "forbidden_origin" | "loopback_required" | "body_too_large" | "invalid_input" | "method_not_allowed" | "unsupported_media_type", message?: string): void {
  const text =
    message ??
    (error in ERROR_MESSAGES ? ERROR_MESSAGES[error as ConnectErrorCode] : error)
  sendJson(res, status, { error, message: text })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export async function handleReachRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: ReachRoutesDeps,
): Promise<boolean> {
  if (path !== "/reach" && !path.startsWith("/reach/")) return false
  const method = (req.method ?? "GET").toUpperCase()

  if (!isLoopbackDirect(req)) {
    sendError(res, 403, "loopback_required", "reach routes are only served to a direct loopback caller")
    return true
  }
  if (!originAllowed(req)) {
    sendJson(res, 403, {
      error: "forbidden_origin",
      message: "cross-origin browser access to reach routes is refused",
    })
    return true
  }
  if (deps.token !== undefined && !bearerMatches(deps.token, req.headers.authorization)) {
    sendError(res, 401, "unauthorized", "the daemon bearer token is required")
    return true
  }

  try {
    if (path === "/reach/connect") {
      if (method !== "POST") {
        sendError(res, 405, "method_not_allowed")
        return true
      }
      if (hasBody(req) && !isJsonContentType(req)) {
        sendError(res, 415, "unsupported_media_type", "writes to /reach must send content-type: application/json")
        return true
      }
      let body: unknown
      try {
        body = await readBoundedJson(req, REACH_CONNECT_BODY_LIMIT)
      } catch (err) {
        if (err instanceof Error && err.message === "body_too_large") {
          sendError(res, 413, "body_too_large", "request body is too large")
          return true
        }
        throw err
      }
      if (!isRecord(body)) {
        sendError(res, 400, "invalid_input", "body must be a JSON object with kind and proof")
        return true
      }
      const kind = body.kind
      const proof = body.proof
      const acceptPlaintextStorage = body.acceptPlaintextStorage
      if (
        typeof kind !== "string" ||
        kind.length === 0 ||
        kind.length > 64 ||
        typeof proof !== "string" ||
        proof.length === 0 ||
        proof.length > 4096 ||
        (acceptPlaintextStorage !== undefined && typeof acceptPlaintextStorage !== "boolean")
      ) {
        sendError(res, 400, "invalid_input", "kind and proof must be non-empty strings")
        return true
      }
      const result = await deps.orchestrator.connect({
        kind,
        proof,
        ...(acceptPlaintextStorage === true ? { acceptPlaintextStorage: true } : {}),
      })
      if (!result.ok) {
        sendJson(res, ERROR_STATUS[result.error], {
          error: result.error,
          message: result.message ?? ERROR_MESSAGES[result.error],
          ...(result.existingId !== undefined ? { existingId: result.existingId } : {}),
        })
        return true
      }
      sendJson(res, 200, result.connect)
      return true
    }

    const progressMatch = /^\/reach\/connect\/([^/]+)$/.exec(path)
    if (progressMatch) {
      if (method !== "GET") {
        sendError(res, 405, "method_not_allowed")
        return true
      }
      let id: string
      try {
        id = decodeURIComponent(progressMatch[1]!)
      } catch {
        sendError(res, 400, "invalid_input", "malformed progress id")
        return true
      }
      const progress = await deps.orchestrator.getProgress(id)
      if (!progress) {
        sendJson(res, 404, { error: "not_found", message: ERROR_MESSAGES.not_found })
        return true
      }
      sendJson(res, 200, progress)
      return true
    }

    if (path === "/reach/connections") {
      if (method !== "GET") {
        sendError(res, 405, "method_not_allowed")
        return true
      }
      const connections = await deps.orchestrator.listConnections()
      sendJson(res, 200, { connections })
      return true
    }

    const testMatch = /^\/reach\/connections\/([^/]+)\/test$/.exec(path)
    if (testMatch) {
      if (method !== "POST") {
        sendError(res, 405, "method_not_allowed")
        return true
      }
      if (hasBody(req) && !isJsonContentType(req)) {
        sendError(res, 415, "unsupported_media_type", "writes to /reach must send content-type: application/json")
        return true
      }
      if (hasBody(req)) {
        try {
          await readBoundedJson(req, REACH_CONNECT_BODY_LIMIT)
        } catch (err) {
          if (err instanceof Error && err.message === "body_too_large") {
            sendError(res, 413, "body_too_large", "request body is too large")
            return true
          }
          throw err
        }
      }
      let id: string
      try {
        id = decodeURIComponent(testMatch[1]!)
      } catch {
        sendError(res, 400, "invalid_input", "malformed connection id")
        return true
      }
      const result = await deps.orchestrator.startTest(id)
      if (!result.ok) {
        sendJson(res, ERROR_STATUS[result.error], { error: result.error, message: result.message ?? ERROR_MESSAGES[result.error] })
        return true
      }
      sendJson(res, 200, { id: result.id, connectionId: result.connectionId, kind: result.kind, expiresAt: result.expiresAt })
      return true
    }

    sendJson(res, 404, { error: "not_found", message: ERROR_MESSAGES.not_found })
    return true
  } catch (err) {
    if (err instanceof Error && err.message === "body_too_large") {
      sendError(res, 413, "body_too_large", "request body is too large")
      return true
    }
    if (err instanceof ReachStoreLockedError) {
      sendJson(res, ERROR_STATUS.store_locked, { error: "store_locked", message: err.detail ?? ERROR_MESSAGES.store_locked })
      return true
    }
    if (err instanceof Error && (err.message === "store_locked" || err.message === "store_failed")) {
      const code = err.message
      sendJson(res, ERROR_STATUS[code], { error: code, message: ERROR_MESSAGES[code] })
      return true
    }
    sendError(res, 500, "internal_error")
    return true
  }
}
