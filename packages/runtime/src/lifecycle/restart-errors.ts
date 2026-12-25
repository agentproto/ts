/** The errors of a session restart, and what each transport sends for them. */
import { SessionRetiredError } from "../sessions/errors.js"
import { isNativeToolsRefusal } from "../tools/native-tools/enforce.js"

/**
 * Why a restart failed — the machine-readable vocabulary every transport
 * (HTTP `POST /sessions/:id/restart`, the `session_restart` MCP verb, the
 * CLI) hands to clients so a UI can show a human sentence AND offer the
 * right next step instead of echoing a provider's raw string.
 *
 * `unsupported_strategy` is an addition beyond the sandbox vocabulary: the
 * pre-sandbox guard (`only agent-adapter sessions are resumable this way`)
 * needs a code of its own for the same reason the sandbox paths do.
 */
export type SessionRestartErrorCode =
  | "sandbox_gone"
  | "sandbox_unreachable"
  | "sandbox_provider_missing"
  | "sandbox_box_start_failed"
  | "no_workspace"
  | "no_workspace_remote"
  | "no_known_branch"
  | "adapter_not_found"
  | "unsupported_strategy"
  | "retired"
  | "override_invalid"
  | "cloud_spawn_refused"
  | "native_tools_unenforceable"

/**
 * The optional "and here's what to do about it" hint a client turns into a
 * button. `spawn-on-branch`/`spawn-fresh` are the two recovery moves for a
 * dead box (re-clone the recorded `wt/` work branch, or start over from the
 * workspace's base branch); `fix-config` carries the literal remediation
 * (the command the user has to run before a restart can succeed at all).
 */
export type SessionRestartAction =
  | { kind: "spawn-on-branch"; branch: string }
  | { kind: "spawn-fresh" }
  | { kind: "fix-config"; detail: string }

/**
 * The one-line human sentence behind each code. Sentences, not fragments:
 * several surfaces (session-chat, the CLI) show `reason` on its own, with
 * the technical `message` as the detail underneath. Overridable per throw
 * site when the generic sentence would be wrong for that specific failure.
 */
export const SESSION_RESTART_REASONS: Record<SessionRestartErrorCode, string> = {
  sandbox_gone:
    "The box this session ran in is gone, so the session can't be resumed where it was.",
  sandbox_unreachable:
    "The box this session ran in isn't answering, so the session can't be resumed there right now.",
  sandbox_provider_missing:
    "This daemon can't reach the sandbox provider that ran this session.",
  sandbox_box_start_failed:
    "A replacement box couldn't be started for this session.",
  no_workspace:
    "This session isn't tied to a registered workspace, so a new box has nothing to clone.",
  no_workspace_remote:
    "This session's workspace has no git remote, so a new box has nothing to clone.",
  no_known_branch:
    "This session recorded no work branch, so a new box has nothing to check out.",
  adapter_not_found: "The adapter this session used isn't installed on this host.",
  unsupported_strategy:
    "This session's restart strategy doesn't run through the agent adapter, so it can't be restarted this way.",
  retired: "This session is retired and is never revived automatically.",
  override_invalid: "That restart override isn't valid for this session.",
  cloud_spawn_refused:
    "This cloud session's workspace remote can't be used, so the session can't be restarted.",
  native_tools_unenforceable:
    "This session runs without built-in tools, and its harness can't be started that way here.",
}

/**
 * A restart failure with a machine-readable `code`, a short human `reason`
 * and — when there is one — an `action` hint a client can turn into a
 * button. `message` stays the technical detail (unchanged from the plain
 * `Error`s these replace), so logs, tests and `--json` output keep reading
 * exactly as before; `reason` is what a person is shown.
 *
 * `status` is the HTTP/MCP rejection status the transports preserve
 * (400 for a rejected override or a session that needs its built-in tools
 * off, 500 for everything else).
 */
export class SessionRestartError extends Error {
  readonly code: SessionRestartErrorCode
  readonly reason: string
  readonly action?: SessionRestartAction
  readonly status: number
  constructor(
    code: SessionRestartErrorCode,
    message: string,
    opts: { reason?: string; action?: SessionRestartAction; status?: number } = {},
  ) {
    super(message)
    this.name = "SessionRestartError"
    this.code = code
    this.reason = opts.reason ?? SESSION_RESTART_REASONS[code]
    if (opts.action) this.action = opts.action
    this.status = opts.status ?? 500
  }
}

/**
 * Thrown when a restart override is invalid — an unknown access profile, or a
 * profile that isn't eligible for the resolved `(adapter, route)` endpoint
 * (SPEC risks Rx/Ry). Carries `status: 400` so the MCP/HTTP surfaces reject the
 * restart with a clear reason instead of ever spawning with the wrong wallet.
 *
 * A {@link SessionRestartError} (`code: "override_invalid"`) so every
 * transport reports it like any other restart failure; `instanceof
 * RestartOverrideError` callers are untouched.
 */
export class RestartOverrideError extends SessionRestartError {
  constructor(message: string) {
    super("override_invalid", message, { status: 400 })
    this.name = "RestartOverrideError"
  }
}

/** The session needs its harness's built-in tools off and it cannot be done: the message says what to do, so it is the reason too. */
export function nativeToolsRestartError(message: string): SessionRestartError {
  return new SessionRestartError("native_tools_unenforceable", message, { reason: message, status: 400 })
}

/** Map a {@link spawnOnFreshBox} `blocker` string onto its code — the three
 *  why-texts #1910 can produce (no workspace, no remote, no known work
 *  branch). Order matters: a workspace blocker also mentions the missing
 *  branch, so the workspace cause wins over the branch one. */
export function restartBlockerCode(blocker: string): SessionRestartErrorCode {
  if (blocker.includes("not tied to a registered workspace")) return "no_workspace"
  if (
    blocker.includes("has no remote configured") ||
    blocker.includes("no longer registered") ||
    blocker.includes("has no git remote")
  )
    return "no_workspace_remote"
  if (blocker.includes("no work branch")) return "no_known_branch"
  return "sandbox_gone"
}

/**
 * The wire shape of a restart failure — `POST /sessions/:id/restart`'s body
 * and the `session_restart` MCP result both carry it. `error.code`/
 * `error.reason`/`error.action` are the typed part; `error.message` and the
 * top-level `message` are the technical detail, kept so every existing
 * reader (`formatHttpError` in the CLI, `describeError` in the VS Code
 * client, `--json` consumers) still finds what it looked for before.
 */
export interface SessionRestartErrorPayload {
  error: {
    code: SessionRestartErrorCode
    reason: string
    message: string
    action?: SessionRestartAction
  }
  message: string
}

/**
 * Build {@link SessionRestartErrorPayload} for a thrown restart error, or
 * `undefined` when the error carries no restart code (a plain `Error` from a
 * driver, say) — callers keep their existing `{error:"restart_failed",
 * message}` fallback for those, which is what "fall back to today's message
 * when no code" means on the client too.
 *
 * `SessionRetiredError` is mapped rather than subclassed: it already extends
 * `SessionNotAliveError` (whose `instanceof` callers must not move) and
 * already carries its own `code`, so only its payload spelling is derived
 * here.
 */
export function sessionRestartErrorPayload(
  thrown: unknown,
): SessionRestartErrorPayload | undefined {
  const err = isNativeToolsRefusal(thrown) ? nativeToolsRestartError(thrown.message) : thrown
  const message = err instanceof Error ? err.message : String(err)
  if (err instanceof SessionRestartError) {
    return {
      error: {
        code: err.code,
        reason: err.reason,
        message,
        ...(err.action ? { action: err.action } : {}),
      },
      message,
    }
  }
  if (err instanceof SessionRetiredError) {
    return {
      error: {
        code: "retired",
        reason: err.continuedTo
          ? `This session was superseded by "${err.continuedTo}" — prompt that session instead.`
          : SESSION_RESTART_REASONS.retired,
        message,
      },
      message,
    }
  }
  return undefined
}

/**
 * The body a transport sends when a restart failed: the typed payload for a
 * coded failure, today's `{error:"restart_failed", message}` for anything
 * else (an uncoded driver error must keep its current shape — no code, no
 * invented reason). Pass the caught `err` straight in; no branching needed.
 */
export function sessionRestartErrorBody(
  err: unknown,
): SessionRestartErrorPayload | { error: "restart_failed"; message: string } {
  return (
    sessionRestartErrorPayload(err) ?? {
      error: "restart_failed",
      message: err instanceof Error ? err.message : String(err),
    }
  )
}

/**
 * HTTP status for a restart failure: the error's own (400 for a rejected
 * override, 500 for the rest), 409 for a retired/superseded row — the status
 * `retiredErrorWire` already uses for a refused prompt — else 500. Note
 * `SessionRetiredError.status` is the SESSION's status string, never an HTTP
 * code, so it is deliberately not read here.
 */
export function sessionRestartErrorStatus(err: unknown): number {
  if (err instanceof SessionRestartError) return err.status
  if (isNativeToolsRefusal(err)) return 400
  if (err instanceof SessionRetiredError) return 409
  return 500
}
