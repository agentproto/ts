/** Leaf helpers of the registry's stop paths, outside `sessions.ts`. */

import type { ChildProcess } from "node:child_process"

/** Human-readable names for `interruptInFlightTurn`'s `caller`, used in the
 *  transcript notice so a `cancelled` turn-end can be traced to the surface
 *  that asked for it. */
export const INTERRUPT_CALLER_LABELS: Record<string, string> = {
  interruptSession: "a stop request (agent_interrupt / POST /sessions/:id/interrupt)",
  enqueuePrompt: "a prompt sent with interrupt: true",
  sendPrompt: "a prompt sent with interrupt: true",
  deliverQueuedPrompt: "a queue deliver-now (session_queue_deliver)",
}

/** SIGTERM/SIGKILL a session's OS child, but ONLY if it actually
 *  spawned. A ChildProcess whose spawn FAILED (bad cwd, missing binary
 *  — `pid` is `undefined` and the async "error" event may not have
 *  fired yet) still holds a live libuv handle whose internal pid is 0,
 *  and `.kill()` on it becomes `kill(0, sig)`: a signal to the CALLER'S
 *  OWN PROCESS GROUP — the daemon and every process it spawned.
 *  (Discovered 2026-08-14: the shutdown kill-loop hitting such a child
 *  SIGTERM'd an entire vitest worker tree.) */
export function killChildIfSpawned(
  child: ChildProcess | undefined,
  signal: NodeJS.Signals,
): void {
  if (!child) return
  if (typeof child.pid !== "number" || child.pid <= 0) return
  try {
    child.kill(signal)
  } catch {
    // already gone
  }
}
