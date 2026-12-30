/**
 * Session kind/status/phase types and the dead-target errors of the sessions
 * registry (`SessionNotAliveError`, `SessionRetiredError`, `SessionUnknownError`,
 * `retiredErrorWire`).
 * Moved verbatim out of `sessions.ts`, which re-exports them.
 */

/** `external` — an inbox-only row for a session the daemon did NOT spawn (a
 *  Claude Desktop Code-tab / plain `claude` CLI session connected over MCP).
 *  It has no process, PTY or adapter: it is never spawned, restarted, reaped
 *  or prompted, and exists only so the session can own an AIP-46 inbox.
 *  Liveness is a window over `lastSeenAt` — see
 *  {@link DEFAULT_EXTERNAL_SESSION_LIVENESS_MS}. */
export type SessionKind = "terminal" | "agent-cli" | "command" | "browser" | "external"
export type SessionStatus =
  | "starting"
  | "running"
  | "exited"
  | "killed"
  | "error"
export type SessionCurrentPhase =
  | "thinking"
  | `tool-call:${string}`
  | "awaiting-input"
  | "awaiting-permission"
  | "idle"
  | "completed"
  | "killed"

/**
 * Thrown by `sendPrompt` / `enqueuePrompt` when the target agent-cli
 * session is dead (status exited/killed/error) and either isn't
 * resumable or its resume attempt already failed. Carries the actual
 * `status` so ingress layers (MCP `agent_prompt`, HTTP
 * `POST /sessions/:id/prompt`) can report a truthful, structured error
 * instead of the prompt silently going nowhere — see the "prompt to a
 * dead session" bug this type fixes at its throw site in
 * `validateAgentTurn`.
 */
export class SessionNotAliveError extends Error {
  readonly sessionId: string
  readonly status: SessionStatus
  constructor(sessionId: string, status: SessionStatus, caller: string) {
    super(`${caller}: session "${sessionId}" is not alive (status=${status})`)
    this.name = "SessionNotAliveError"
    this.sessionId = sessionId
    this.status = status
  }
}

/**
 * `sendMessage` aimed at an id the registry does not hold at all (never
 * created, or gone from memory). A dead target for every automated sender
 * (sentinel, follow): there is nothing to deliver to now, and it must not be
 * retried as if it were a transient failure. Deliberately NOT a
 * {@link SessionNotAliveError} (that one means "the row exists but ended", and
 * the HTTP and dead-route callers map it to their own handling); the sentinel
 * platform port recognises both.
 */
export class SessionUnknownError extends Error {
  readonly sessionId: string
  constructor(sessionId: string, caller: string) {
    super(`${caller}: no session "${sessionId}"`)
    this.name = "SessionUnknownError"
    this.sessionId = sessionId
  }
}

/** A prompt refused before admission (HTTP 403): reserved compaction or a structured answer the caller may not give. */
export class PromptRefusedError extends Error {
  readonly status = 403 as const
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = "PromptRefusedError"
    this.code = code
  }
}

/**
 * A prompt / revival aimed at a RETIRED row (see `isRetired`). Extends
 * {@link SessionNotAliveError} so every existing "dead target" catch (sentinel,
 * follow, inbound) keeps routing it to its dead-session handler. `code` is the
 * internal discriminator: `session_superseded` (with `continuedTo` naming the
 * successor) when the row has a replacement, else `session_retired`.
 *
 * On the wire it is still `session_not_alive` (clients already handle that
 * code); {@link retiredErrorWire} adds `reason: "superseded" | "retired"` and
 * `continuedTo` so a client can tell "dead" from "replaced" and where to go.
 */
export class SessionRetiredError extends SessionNotAliveError {
  readonly code: "session_superseded" | "session_retired"
  readonly reason: "superseded" | "retired"
  readonly continuedTo?: string
  constructor(sessionId: string, status: SessionStatus, caller: string, continuedTo?: string) {
    super(sessionId, status, caller)
    this.name = "SessionRetiredError"
    this.code = continuedTo ? "session_superseded" : "session_retired"
    this.reason = continuedTo ? "superseded" : "retired"
    if (continuedTo) this.continuedTo = continuedTo
    this.message = continuedTo
      ? `${caller}: session "${sessionId}" was superseded by "${continuedTo}" (session_superseded) — prompt "${continuedTo}" instead`
      : `${caller}: session "${sessionId}" is retired (session_retired) and is never revived automatically`
  }
}

/** The wire body (HTTP 409 / MCP error JSON) for a refused retired-row
 *  prompt: `error` stays `session_not_alive`; `reason` + `continuedTo` are the
 *  additive detail. */
export function retiredErrorWire(err: SessionRetiredError): {
  error: "session_not_alive"
  reason: "superseded" | "retired"
  message: string
  status: SessionStatus
  continuedTo?: string
} {
  return {
    error: "session_not_alive",
    reason: err.reason,
    message: err.message,
    status: err.status,
    ...(err.continuedTo ? { continuedTo: err.continuedTo } : {}),
  }
}
