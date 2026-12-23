/**
 * What `session_monitor` answers, shared by its two ways of answering: the
 * blocking wait (`monitorSessionWait`, bus hit) and the detached wait (the
 * one-shot follow settling its tool job, `session-monitor-adapter.ts`).
 * One copy of the payload and of the `isError` treatment, so a detached
 * monitor tells the caller exactly what a blocking one would have.
 */

import type { SessionEvent } from "../sessions/event-bus.js"
import type { SessionDescriptor } from "../sessions/types.js"
import type { SessionWaitResult } from "./orchestration-tools.js"

/** The slice of the sessions registry the payload reads. */
export interface SessionDescribing {
  get(id: string): SessionDescriptor | undefined
}

/** `session_monitor`'s MCP response shape: the wait result plus a `hint` on a timeout. */
export interface SessionMonitorResult extends SessionWaitResult {
  hint?: string
}

/** The shape every MCP tool handler returns. */
export interface SessionMonitorToolResult {
  [key: string]: unknown
  content: Array<{ type: "text"; text: string }>
  isError?: true
}

/** The argument shapes `session_monitor` accepts for the watched sessions. */
export interface SessionMonitorIdArgs {
  sessionIds?: string | string[] | undefined
  sessionId?: string | undefined
  idOrName?: string | undefined
  slug?: string | undefined
  id?: string | undefined
}

/** Coalesce the accepted argument shapes into the watched-id list (as given, not resolved). */
export function watchedIdsOf(input: SessionMonitorIdArgs): string[] {
  const fromSessionIds =
    input.sessionIds === undefined ? [] : Array.isArray(input.sessionIds) ? input.sessionIds : [input.sessionIds]
  const singular = input.sessionId ?? input.idOrName ?? input.slug ?? input.id
  return [...fromSessionIds, ...(singular ? [singular] : [])]
}

/** The wait result of a lifecycle event on a watched session (the bus hit). */
export function busHitResult(registry: SessionDescribing, ev: SessionEvent): SessionWaitResult | undefined {
  const sessionId = (ev as { sessionId?: string }).sessionId
  if (!sessionId) return undefined
  const desc = registry.get(sessionId)
  // `empty`/`reason`/`error` only exist on `session:turn-end`.
  const evTurnEnd = ev.type === "session:turn-end" ? ev : undefined
  return {
    sessionId,
    event: ev.type.replace("session:", ""),
    source: "bus",
    awaitingInput: desc?.awaitingInput ?? false,
    status: desc?.status ?? "unknown",
    ...(desc?.awaitingQuestion ? { question: desc.awaitingQuestion } : {}),
    ...(desc?.interrupted ? { interrupted: true } : {}),
    ...(evTurnEnd?.empty ? { empty: true } : {}),
    ...(evTurnEnd?.reason !== undefined ? { reason: evTurnEnd.reason } : {}),
    ...(evTurnEnd?.error !== undefined ? { error: evTurnEnd.error } : {}),
  }
}

const textResult = (body: unknown, isError: boolean): SessionMonitorToolResult => ({
  content: [{ type: "text", text: JSON.stringify(body) }],
  ...(isError ? { isError: true as const } : {}),
})

/**
 * The tool result of a wait result. `since` is the caller's cursor, echoed on a
 * ring-replay hit so callers can chain. A silent no-op turn and a failed turn
 * are errors (`isError`), not a green check with a field nobody reads.
 */
export function sessionMonitorToolResult(result: SessionWaitResult, since?: number): SessionMonitorToolResult {
  const payload: SessionMonitorResult = { ...result }
  if (result.source === "ring" && since !== undefined) payload.since = since
  // A timeout is exactly the moment a polling loop is grinding away: nudge
  // shell-capable callers toward the uncapped CLI wait.
  if (result.timedOut) {
    payload.hint =
      "If you have shell access, prefer `agentproto sessions wait <id> " +
      "[--until <event>]` instead of polling this tool in a loop — it's " +
      "a scriptable blocking wait with no 49s cap."
  }
  if (result.empty === true) {
    return textResult(
      {
        ...payload,
        error:
          `session ${result.sessionId} produced an empty turn — no assistant output or ` +
          `tool call (commonly an auth failure or an invalid model id)`,
      },
      true,
    )
  }
  if (result.reason === "error") {
    // `result.error` is the adapter's own captured message: fold it into the diagnostic.
    const detail = result.error ? `: ${result.error}` : " (commonly an auth failure)"
    return textResult(
      {
        ...payload,
        error:
          `session ${result.sessionId} ended its turn with reason 'error' — the ` +
          `adapter reported a failed turn${detail}`,
      },
      true,
    )
  }
  return textResult(payload, false)
}
