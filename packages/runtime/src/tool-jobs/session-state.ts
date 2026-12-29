/**
 * Session-side state of open tool jobs (docs/design/tool-call-detach.md, section 4).
 *
 * Small adapters from the tool-job registry to the session layer. Each takes
 * the registry as a structural parameter, so this file compiles against
 * `types.ts` alone; `index.ts` calls them:
 *
 *  - {@link toolJobWaitingSource}: the `listToolJobs` provider of
 *    `buildWaitingOnIndex` (one `tool-job` waitingOn entry per open job);
 *  - {@link holdsOpenToolJob}: the `holdsToolJob` predicate of the idle
 *    reaper, `hasSessionWait` and the task wake (an open job spares the
 *    session: its report will wake it);
 *  - {@link cancelJobsOnSessionKill}: cancels a session's open jobs when it
 *    is killed.
 */

import type { WaitingOnSessionInfo, WaitingOnToolJobSource } from "../sessions/waiting-on.js"
import { toolJobWaitingOn, type ToolJobRegistry } from "./types.js"

/** `buildWaitingOnIndex` provider: the open jobs of every known session. */
export function toolJobWaitingSource(
  registry: Pick<ToolJobRegistry, "openJobs" | "openCount">,
): (sessions: Iterable<WaitingOnSessionInfo>) => WaitingOnToolJobSource[] {
  return sessions => {
    const out: WaitingOnToolJobSource[] = []
    for (const s of sessions) {
      if (registry.openCount(s.id) === 0) continue
      for (const job of registry.openJobs(s.id)) {
        const e = toolJobWaitingOn(job)
        out.push({ id: e.target.id, callerSessionId: s.id, label: e.label, since: e.since })
      }
    }
    return out
  }
}

/** True while `sessionId` holds at least one open (detached, running) job. */
export function holdsOpenToolJob(registry: Pick<ToolJobRegistry, "openCount">): (sessionId: string) => boolean {
  return sessionId => registry.openCount(sessionId) > 0
}

/** The slice of the session event bus the kill hook reads. */
export interface ToolJobKillEvents {
  on(
    type: "session:exited",
    handler: (ev: { sessionId: string; status: "exited" | "killed" | "error"; reason?: string }) => void,
  ): () => void
}

/** Reasons that end a session without the operator or caller meaning to stop
 *  its work: the jobs survive them (a restart resumes the session). */
export const KEEP_JOBS_REASONS: ReadonlySet<string> = new Set(["daemon-restart", "idle-reaped", "guard-reaped", "memory-guard-stopped"])

/**
 * Cancel every open job of a session once it is killed. Returns the
 * unsubscribe function. A natural exit or an error leaves the jobs running
 * (the report resumes the session), as does a restart or an idle reap.
 */
export function cancelJobsOnSessionKill(
  registry: Pick<ToolJobRegistry, "cancelAllForCaller">,
  events: ToolJobKillEvents,
): () => void {
  return events.on("session:exited", ev => {
    if (ev.status !== "killed") return
    if (ev.reason !== undefined && KEEP_JOBS_REASONS.has(ev.reason)) return
    registry.cancelAllForCaller(ev.sessionId)
  })
}
