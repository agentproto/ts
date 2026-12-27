/**
 * Turn-idle watchdog bookkeeping for one ACP prompt turn.
 *
 * Some ACP servers (opencode) answer with their final assistant text and then
 * never resolve `session/prompt`, so the watchdog is what closes the turn.
 * That silence after finished text, with no tool call still open, is a normal
 * completion — not a stall. Keep `watchdog-timeout` for a real block: no
 * completed text, or a tool call left open, or a question/permission turn.
 */

import type { StreamEvent } from "../types.js"

export interface WatchdogTurnState {
  /** Tool calls announced and not yet resulted. */
  pendingToolCallIds: Set<string>
  /** True when the newest work event was non-empty assistant text. */
  lastWorkWasText: boolean
}

/** Work frames considered when deciding whether a silent stop finished a
 *  turn. Usage/cost/mode metadata alone does not change the answer. */
const WATCHDOG_WORK_KINDS: ReadonlySet<string> = new Set([
  "text-delta",
  "thought",
  "tool-call",
  "tool-result",
  "plan",
  "agent-prompt",
])

export function newWatchdogTurnState(): WatchdogTurnState {
  return { pendingToolCallIds: new Set(), lastWorkWasText: false }
}

/** Fold one in-turn stream event into the watchdog's last-work state. */
export function noteWatchdogTurnEvent(turn: WatchdogTurnState, evt: StreamEvent): void {
  if (evt.kind === "tool-call" && evt.toolCallId) {
    turn.pendingToolCallIds.add(evt.toolCallId)
  } else if (evt.kind === "tool-result" && evt.toolCallId) {
    turn.pendingToolCallIds.delete(evt.toolCallId)
  }
  if (evt.kind === "text-delta") {
    if (evt.text?.trim()) turn.lastWorkWasText = true
  } else if (WATCHDOG_WORK_KINDS.has(evt.kind)) {
    turn.lastWorkWasText = false
  }
}

/** An incoming user message (steered text or an echo) is new input the agent
 *  still has to answer; a silent stop after it is a stall, not a finished
 *  final answer. */
export function noteWatchdogTurnUserMessage(turn: WatchdogTurnState): void {
  turn.lastWorkWasText = false
}

/** The reason the watchdog synthesizes for this turn. */
export function watchdogTurnEndReason(turn: WatchdogTurnState): "completed" | "watchdog-timeout" {
  return turn.pendingToolCallIds.size === 0 && turn.lastWorkWasText
    ? "completed"
    : "watchdog-timeout"
}
