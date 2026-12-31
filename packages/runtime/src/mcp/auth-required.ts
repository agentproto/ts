/**
 * What an agent is told when an imported MCP server is not connected: which
 * server, and what to do about it. The agent cannot connect a service itself
 * (a person has to sign in and approve), so the sentence tells it to ask.
 */

import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js"

export interface AuthRequiredHint {
  /** The import's alias, as `mcp_login_start` takes it. */
  alias: string
  /** One sentence the agent can follow and relay. */
  action: string
}

export function authRequiredHint(alias: string): AuthRequiredHint {
  return {
    alias,
    action:
      `Ask the person to connect "${alias}": call mcp_login_start {"alias":"${alias}"} and give them the ` +
      `authorization link it returns, then call mcp_login_complete with the loginId. Do not retry the call until it reports "connected".`,
  }
}

/** How a failed MCP request should be treated by its caller. */
export type McpFailureVerdict = "auth_required" | "refused" | "other"

export interface McpFailure {
  verdict: McpFailureVerdict
  /** HTTP status carried by the error object, when the transport exposes it. */
  status?: number
  /** A 403 whose `WWW-Authenticate` header names the `insufficient_scope` error. */
  insufficientScope: boolean
  /** Error text with the HTTP status (and for 403, what kind of refusal) kept. */
  message: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function httpStatus(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined
  if (typeof value === "string" && /^[45]\d\d$/.test(value)) return Number(value)
  return undefined
}

/** The HTTP status the error object carries, if any. The transport error
 *  classes (`StreamableHTTPError`, `SseError`) expose it as `.code`; some
 *  wrappers/events carry `.status`, `.statusCode` or a `.response`. */
export function mcpErrorStatus(err: unknown): number | undefined {
  const direct = isRecord(err) ? err : undefined
  if (err instanceof StreamableHTTPError || err instanceof SseError) {
    const code = httpStatus(err.code)
    if (code !== undefined) return code
  }
  if (!direct) return undefined
  for (const candidate of [
    direct.status,
    direct.statusCode,
    direct.code,
    isRecord(direct.response) ? direct.response.status : undefined,
    isRecord(direct.response) ? direct.response.statusCode : undefined,
    isRecord(direct.event) ? direct.event.code : undefined,
    isRecord(direct.event) ? direct.event.status : undefined,
    isRecord(direct.event) ? direct.event.statusCode : undefined,
  ]) {
    const status = httpStatus(candidate)
    if (status !== undefined) return status
  }
  return undefined
}

function headerFrom(headers: unknown, name: string): string | undefined {
  const lower = name.toLowerCase()
  if (!headers) return undefined
  if (typeof headers === "object" && "get" in headers && typeof headers.get === "function") {
    try {
      const value = headers.get(name)
      if (typeof value === "string") return value
    } catch {
      // not a Headers-like object after all
    }
  }
  if (Array.isArray(headers)) {
    const found = headers.find(
      entry => Array.isArray(entry) && typeof entry[0] === "string" && entry[0].toLowerCase() === lower
    )
    return Array.isArray(found) && typeof found[1] === "string" ? found[1] : undefined
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() !== lower) continue
      if (typeof value === "string") return value
      if (Array.isArray(value) && value.every(v => typeof v === "string")) return value.join(", ")
    }
  }
  return undefined
}

/** The `WWW-Authenticate` header of a 403 response, when the error exposes
 *  headers (directly, on a wrapped response, or on an SSE event). */
function wwwAuthenticateOf(err: unknown): string | undefined {
  if (!isRecord(err)) return undefined
  const response = isRecord(err.response) ? err.response : undefined
  const event = isRecord(err.event) ? err.event : undefined
  const eventResponse = event && isRecord(event.response) ? event.response : undefined
  const directString =
    typeof err.wwwAuthenticate === "string"
      ? err.wwwAuthenticate
      : typeof err.wwwAuthenticateHeader === "string"
        ? err.wwwAuthenticateHeader
        : undefined
  if (directString) return directString
  for (const headers of [err.headers, response?.headers, event?.headers, eventResponse?.headers]) {
    const value = headerFrom(headers, "www-authenticate")
    if (value) return value
  }
  return undefined
}

function hasInsufficientScope(err: unknown): boolean {
  if (!isRecord(err)) return false
  const marker = err.error === "insufficient_scope"
  if (marker) return true
  const header = wwwAuthenticateOf(err)
  if (!header) return false
  // RFC 6750 auth-param: error="insufficient_scope" or error=insufficient_scope.
  return /(?:^|[\s,])error\s*=\s*(?:"insufficient_scope"|insufficient_scope)(?:$|[\s,])/i.test(header)
}

function withStatus(message: string, status: number): string {
  if (new RegExp(`\\b${status}\\b`).test(message)) return message
  const base = message.replace(/\s+$/, "")
  return `${base}${base.length > 0 ? " " : ""}(HTTP ${status})`
}

function forbiddenMessage(raw: string, insufficientScope: boolean): string {
  const detail = insufficientScope
    ? "access refused: authorization is missing the required scope (insufficient_scope)"
    : "access denied: this action is refused"
  const base = raw.replace(/\s+$/, "")
  return `${base}${base.length > 0 ? " " : ""}(HTTP 403: ${detail}; the connection is kept)`
}

/** Describe an MCP failure from its HTTP status first, falling back to its
 *  text only when no status is available. */
export function describeMcpFailure(err: unknown): McpFailure {
  const raw = err instanceof Error ? err.message : String(err)
  const status = mcpErrorStatus(err)
  if (status === 401) {
    return { verdict: "auth_required", status, insufficientScope: false, message: withStatus(raw, 401) }
  }
  if (status === 403) {
    const insufficientScope = hasInsufficientScope(err)
    return { verdict: "refused", status, insufficientScope, message: forbiddenMessage(raw, insufficientScope) }
  }
  if (status !== undefined) {
    return { verdict: "other", status, insufficientScope: false, message: withStatus(raw, status) }
  }
  if (err instanceof UnauthorizedError || /oauth login required|\b401\b|unauthori[sz]ed/i.test(raw)) {
    return { verdict: "auth_required", insufficientScope: false, message: raw }
  }
  return { verdict: "other", insufficientScope: false, message: raw }
}

/** Shared error text for the proxy and the MCP Apps host. */
export function describeMcpError(err: unknown): string {
  return describeMcpFailure(err).message
}

/** True for the messages a connection error carries when the server wants a sign-in. */
export function looksLikeAuthFailure(message: string): boolean {
  // A formatted 403 refusal is about one action, never a sign-in request.
  if (/\(HTTP 403:/.test(message)) return false
  return /oauth login required|\b401\b|unauthori[sz]ed/i.test(message)
}
