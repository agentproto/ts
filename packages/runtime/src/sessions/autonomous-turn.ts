/**
 * State and close-reason rules for an autonomous (out-of-turn) turn.
 * Extracted from `sessions.ts` so the frozen registry file does not grow.
 */

import type { AgentStreamEvent } from "./stream-event.js"

/** Out-of-turn event kinds that mean the model is actually working. Task
 *  lifecycle, usage and capability metadata alone do not open a turn. */
export const AUTONOMOUS_WORK_KINDS: ReadonlySet<string> = new Set([
  "text-delta",
  "thought",
  "tool-call",
  "tool-result",
  "plan",
  "agent-prompt",
])

export interface AutonomousTurnState {
  /** Tool calls announced and not yet resulted — synthesized at close,
   *  and the silence-close fallback holds off while any are open. */
  pendingToolCallIds: Set<string>
  /** True when the newest out-of-turn work event was non-empty assistant
   *  text: a silent stop then is the harness omitting its closing cost
   *  frame, not a stalled turn. */
  lastEventWasText?: boolean
  silenceTimer?: ReturnType<typeof setTimeout>
}

/** State for a freshly opened autonomous turn. */
export function newAutonomousTurnState(): AutonomousTurnState {
  return { pendingToolCallIds: new Set(), lastEventWasText: false }
}

/** Fold one out-of-turn event into the turn's tool-call and last-frame state. */
export function noteAutonomousTurnEvent(auto: AutonomousTurnState, evt: AgentStreamEvent): void {
  if (evt.toolCallId) {
    if (evt.kind === "tool-call") auto.pendingToolCallIds.add(evt.toolCallId)
    else if (evt.kind === "tool-result") auto.pendingToolCallIds.delete(evt.toolCallId)
  }
  if (evt.kind === "text-delta") {
    if (evt.text?.trim()) auto.lastEventWasText = true
  } else if (AUTONOMOUS_WORK_KINDS.has(evt.kind)) {
    auto.lastEventWasText = false
  }
}

/** Why the silence timer closes an autonomous turn. Some harnesses omit the
 *  closing cost frame on an autonomous wake, leaving final assistant text as
 *  the last thing on the wire: a silent stop after text, with no tool call
 *  left open, is a normal completion. An open tool call or a last work frame
 *  that was not assistant text stays a `watchdog-timeout`. */
export function autonomousSilenceCloseReason(
  auto: AutonomousTurnState
): "completed" | "watchdog-timeout" {
  return auto.pendingToolCallIds.size === 0 && auto.lastEventWasText === true
    ? "completed"
    : "watchdog-timeout"
}
