import type { SessionDescriptor } from "../session-descriptor.js"

/**
 * Reset the ephemeral in-flight fields a descriptor accumulates mid-turn
 * (busy, awaiting-input/-question/-permission, blockedOn) back to idle.
 * `runAgentTurn`'s own `finally` block does exactly this whenever a turn
 * ends normally — including a live `kill()`, since that aborts the
 * in-flight `send()` and lets the same `finally` run. But a session
 * force-terminated from OUTSIDE that turn loop — the daemon process dying
 * underneath it (discovered at next boot) or a shutdown that SIGTERMs
 * whatever's still busy — never reaches that `finally`, so without this
 * the flags stay frozen at whatever they were the instant the daemon went
 * away: a session can end up "killed" yet forever "busy". Both forced-
 * termination sites below call this before persisting the terminal status.
 */
export function clearInFlightFlags(desc: SessionDescriptor): void {
  desc.busy = false
  desc.awaitingInput = false
  desc.awaitingQuestion = undefined
  delete desc.awaitingPermission
  desc.blockedOn = undefined
  desc.pendingToolCallId = undefined
  // A dead row carries no live parked-with-background-tasks flag — the
  // "ended its turn with work pending" heuristic is meaningless once the
  // session is gone. No bus event here: this runs on forced-termination
  // paths (kill/shutdown/boot-reclassify) where session:exited is the
  // signal consumers key on; a bg-tasks-cleared would be noise.
  delete desc.pendingBgTasks
  // Nor any live background task: its process is gone with the session.
  delete desc.backgroundTasks
}
