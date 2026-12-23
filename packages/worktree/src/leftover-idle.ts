/**
 * How long a worktree must stay quiet before `resolveLeftovers` settles it.
 *
 * File age alone cannot tell finished work from a pause, so one window for
 * everything has to be long. The session registry knows how the last agent in
 * the worktree ended; the clearer that end, the shorter the wait:
 *
 *   - marked completed: nobody means to come back;
 *   - stopped on purpose, with no parent still open: probably done;
 *   - anything that may be picked up again (a parent still open, a turn cut
 *     short, a daemon restart, an idle reap, a crash, a usage cap, an unknown
 *     reason);
 *   - no agent session known (evicted, or run outside the daemon): only the
 *     files speak, so the longest wait.
 */
import type { SessionRef } from "./provenance.js"

/** Idle hours per kind of ending, when the gc rules set no `minIdleHours`. */
export const LEFTOVER_IDLE_HOURS = { completed: 1, stopped: 6, resumable: 24, unknown: 48 } as const

const COMPLETED = new Set(["operator-completed", "steward-completed"])
/** Deliberate ends. Any reason not listed here or above waits as `resumable`. */
const STOPPED = new Set(["operator-stopped", "steward-abandoned", "parent-exited"])
const LIVE = new Set(["starting", "running"])

export interface LeftoverIdleRule {
  hours: number
  /** When the last agent session ended (ms), or null when none is known. */
  endedAt: number | null
  /** Why this window, for the report. */
  why: string
}

/**
 * @param sessions the sessions that worked in the worktree
 * @param registry every known session, to look the parent up
 */
export function leftoverIdleRule(sessions: readonly SessionRef[], registry: readonly SessionRef[]): LeftoverIdleRule {
  let last: { session: SessionRef; endedAt: number } | null = null
  for (const session of sessions) {
    // A command or terminal run in the worktree says nothing about its agent.
    if (session.kind !== undefined && session.kind !== "agent-cli") continue
    const endedAt = Date.parse(session.endedAt ?? "")
    if (Number.isFinite(endedAt) && (last === null || endedAt > last.endedAt)) last = { session, endedAt }
  }
  if (last === null) return { hours: LEFTOVER_IDLE_HOURS.unknown, endedAt: null, why: "no ended agent session is known for it" }

  const { session, endedAt } = last
  const rule = (kind: keyof typeof LEFTOVER_IDLE_HOURS, why: string): LeftoverIdleRule => ({ hours: LEFTOVER_IDLE_HOURS[kind], endedAt, why })
  if (session.killedMidTurn) return rule("resumable", "its last session was cut mid-turn")
  if (COMPLETED.has(session.endedReason ?? "")) return rule("completed", "its last session was marked completed")
  if (!STOPPED.has(session.endedReason ?? "")) return rule("resumable", `its last session may resume (${session.endedReason ?? session.status})`)
  if (session.parentSessionId !== undefined) {
    const parent = registry.find((s) => s.id === session.parentSessionId)
    if (!parent) return rule("resumable", "its last session's parent is unknown")
    if (LIVE.has(parent.status)) return rule("resumable", "its last session's parent is still open")
  }
  return rule("stopped", "its last session was stopped")
}
