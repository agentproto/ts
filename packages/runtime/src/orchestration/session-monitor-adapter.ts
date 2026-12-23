/**
 * `session_monitor` wait adapter (docs/design/tool-call-detach.md, section 5.3).
 *
 * At the detach threshold the blocking wait is released and this adapter arms
 * a one-shot follow (`SessionFollow.once`) for the calling session over the
 * watched sessions. The follow engine fires it on the first matching event:
 * the engine asks `session-follow-once.ts` whether an open job wants the event
 * (a `skip` leaves the follow armed), then removes the follow before any
 * delivery. This adapter says yes and settles the job with the
 * very payload a blocking `session_monitor` returns; no digest is sent, so the
 * job report is the caller's only prompt. When no job is open any more (the
 * daemon restarted, the follow survived on disk) the engine sends the ordinary
 * digest instead.
 *
 * Everything here is process level: the daemon registers this adapter again on
 * every MCP connection, so the open monitors live at module scope and the
 * caller comes only from `job.callerSessionId`.
 */

import type { SessionsRegistry } from "../sessions/registry-interface.js"
import type { ToolJobHandle, WaitDetachAdapter } from "../tool-jobs/wait-adapters.js"
import type { FollowEvent, SessionFollow, SessionFollowStore } from "./session-follow-store.js"
import { toolJobRegistry } from "../tool-jobs/registry.js"
import { claimOnceFollow, hasOnceFollowClaim } from "./session-follow-once.js"
import {
  busHitResult,
  sessionMonitorToolResult,
  watchedIdsOf,
  type SessionMonitorIdArgs,
} from "./session-monitor-result.js"

/** The arguments of a `session_monitor` call the adapter reads. */
export interface SessionMonitorArgs extends SessionMonitorIdArgs {
  event?: "turn-end" | "awaiting-input" | "exited" | "any" | undefined
}

export interface SessionMonitorAdapterDeps {
  registry: Pick<SessionsRegistry, "get" | "findByIdOrName">
  followStore: SessionFollowStore
  /** Open detached tool jobs of a session. Default: the shared tool-job registry. */
  openToolJobs?: (sessionId: string) => number
}

/** The follow events that match the tool's `event` argument exactly. */
export function followEventsOf(event: SessionMonitorArgs["event"]): FollowEvent[] {
  switch (event ?? "any") {
    case "turn-end":
      return ["turn-end", "awaiting-input"]
    case "awaiting-input":
      return ["awaiting-input"]
    case "exited":
      return ["exited", "crashed"]
    default:
      return ["turn-end", "awaiting-input", "exited", "crashed"]
  }
}

/** The bus events a blocking `session_monitor` of this `event` returns on. */
function busTypesOf(event: SessionMonitorArgs["event"]): readonly string[] {
  switch (event ?? "any") {
    case "turn-end":
      return ["session:turn-end", "session:awaiting-input"]
    case "awaiting-input":
      return ["session:awaiting-input"]
    case "exited":
      return ["session:exited"]
    default:
      return ["session:turn-end", "session:awaiting-input", "session:exited"]
  }
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const x = new Set(a)
  return x.size === new Set(b).size && b.every(v => x.has(v))
}

/** setTimeout stores its delay on 32 bits: a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1

interface OpenMonitor {
  followId: string
  job: ToolJobHandle
  store: SessionFollowStore
  expiryTimer: ReturnType<typeof setTimeout> | undefined
  unclaim: () => void
}

const open = new Map<string, OpenMonitor>()
const watchedStores = new WeakSet<SessionFollowStore>()

/** Release everything an open monitor holds. Returns it, or undefined when it was already closed. */
function close(followId: string): OpenMonitor | undefined {
  const monitor = open.get(followId)
  if (!monitor) return undefined
  open.delete(followId)
  if (monitor.expiryTimer) clearTimeout(monitor.expiryTimer)
  monitor.unclaim()
  return monitor
}

/** A follow removed by any other path (operator, sweep, retirement, watched sessions ended) while its job is open. */
function onRemovedWhileOpen(follow: SessionFollow): void {
  const monitor = close(follow.id)
  if (!monitor) return
  const expired = follow.expiresAt !== undefined && Date.parse(follow.expiresAt) <= Date.now()
  if (expired) {
    monitor.job.timeOut("session_monitor: nothing happened on the watched sessions before the follow expired")
    return
  }
  monitor.job.fail(
    new Error(
      "session_monitor: the follow behind this wait was removed before any event " +
        "(the watched sessions ended without a matching event, or it was removed by an operator)",
    ),
  )
}

function armExpiry(monitor: OpenMonitor, expiresAt: string | undefined): void {
  if (!expiresAt) return
  const arm = (): void => {
    const left = Date.parse(expiresAt) - Date.now()
    if (!Number.isFinite(left)) return
    if (left > 0) {
      monitor.expiryTimer = setTimeout(arm, Math.min(left, MAX_TIMER_MS))
      monitor.expiryTimer.unref?.()
      return
    }
    if (!close(monitor.followId)) return
    monitor.store.consumeOnce(monitor.followId)
    monitor.job.timeOut("session_monitor: nothing happened on the watched sessions before the follow expired")
  }
  arm()
}

export function createSessionMonitorAdapter(deps: SessionMonitorAdapterDeps): WaitDetachAdapter<SessionMonitorArgs> {
  const { registry, followStore } = deps
  const openToolJobs = deps.openToolJobs ?? ((id: string): number => toolJobRegistry.openCount(id))

  /** Watched ids other than the caller, names resolved to ids. */
  const watchedOf = (args: SessionMonitorArgs, caller: string): string[] =>
    [...new Set(watchedIdsOf(args).map(q => registry.findByIdOrName(q)?.id ?? q))].filter(id => id !== caller)
  if (!watchedStores.has(followStore)) {
    watchedStores.add(followStore)
    followStore.onRemoved(onRemovedWhileOpen)
  }

  return {
    // False when nothing can ever wake the caller: a child that already finished its turn, dead,
    // unknown sessions, or only the caller itself. The call then stays a short blocking wait and
    // answers exactly as without detach (a `timedOut` the agent can act on), instead of waiting
    // for up to the follow's lifetime.
    canDetach(args, callerSessionId) {
      const alive = (s: { status: string; processAlive?: boolean }): boolean =>
        (s.status === "running" || s.status === "starting") && s.processAlive !== false
      return watchedOf(args, callerSessionId).some(id => {
        const s = registry.get(id)
        if (!s) return false
        if (s.status === "starting") return true
        if (!alive(s)) return false
        // A live session on an `exited` wait is a legitimate long wait, idle or not.
        if (args.event === "exited") return true
        // A session with no turn, no queued prompt and no open tool job will not do anything by itself;
        // one that holds a detached job looks idle but its report will wake it.
        return s.busy === true || (s.promptQueue?.length ?? 0) > 0 || openToolJobs(id) > 0
      })
    },

    // No `await` anywhere: the follow is armed in the synchronous step that releases the blocking wait.
    async subscribe(args, job) {
      const watched = watchedOf(args, job.callerSessionId)
      if (watched.length === 0) {
        job.fail(new Error("session_monitor: a session cannot monitor itself; pass the ids of other sessions"))
        return
      }
      if (!watched.some(id => registry.get(id) !== undefined)) {
        job.fail(new Error(`session_monitor: none of these is a known session: ${watched.join(", ")}`))
        return
      }
      // An unknown id could never produce an event (a blocking wait matches on the resolved id, and a
      // session's id is generated), and a missing row never counts as ended: keep it out of the selector
      // so the follow closes when every known watched session has ended.
      const known = watched.filter(id => registry.get(id) !== undefined)
      const sorted = [...known].sort()
      const prefix = `monitor:${args.event ?? "any"}:${sorted.join(",")}:`
      const events = followEventsOf(args.event)
      // After a daemon restart the previous call's follow is still on disk with no job behind
      // it: replace it, so the same session never holds two subscriptions for one wait.
      for (const stale of followStore.list({ follower: job.callerSessionId })) {
        // Matched on what the follow watches now, not on its key: a retarget moves the selector but
        // leaves the old id in the key.
        if (stale.once === true && sameSet(stale.events, events) && sameSet(stale.selector.sessionIds ?? [], known) && !hasOnceFollowClaim(stale.id)) {
          followStore.remove(stale.id)
        }
      }
      const { follow } = followStore.upsert({
        key: `${prefix}${job.jobId}`,
        follower: job.callerSessionId,
        selector: { sessionIds: known },
        events,
        batchMs: 0,
        skipEmptyTurns: false,
        // A supervisor mostly watches its own children, which the default would exclude.
        excludeFollowerChildren: false,
        once: true,
      })
      const monitor: OpenMonitor = {
        followId: follow.id,
        job,
        store: followStore,
        expiryTimer: undefined,
        unclaim: claimOnceFollow(follow.id, ev => {
          // The follow also matches a turn end that left the session awaiting input as `awaiting-input`;
          // the job settles only on an event the blocking wait would have returned on, so it waits on.
          if (!busTypesOf(args.event).includes(ev.type)) return "skip"
          // A cancelled job swallows the event: its caller asked to stop hearing about it.
          if (job.signal.aborted) {
            close(follow.id)
            return "claimed"
          }
          // The hit is computed before the monitor is closed; without one, or on a throw, the job fails
          // instead of staying open with nothing left to settle it.
          try {
            const hit = busHitResult(registry, ev)
            if (!hit) throw new Error("session_monitor: the event that woke the follow carries no session")
            close(follow.id)
            job.settle(sessionMonitorToolResult(hit))
          } catch (err) {
            close(follow.id)
            job.fail(err instanceof Error ? err : new Error(String(err)))
            return "claimed"
          }
          // A caller that was superseded (and is no longer alive) cannot receive the job report: its
          // successor, which the follow was moved to, gets the digest instead.
          const caller = registry.get(job.callerSessionId)
          const superseded = caller?.continuedTo !== undefined && caller.status !== "running" && caller.status !== "starting"
          return superseded ? "digest" : "claimed"
        }),
      }
      open.set(follow.id, monitor)
      armExpiry(monitor, follow.expiresAt)
    },

    async unsubscribe(job) {
      for (const monitor of [...open.values()]) {
        if (monitor.job.jobId !== job.jobId) continue
        close(monitor.followId)
        monitor.store.consumeOnce(monitor.followId)
      }
    },
  }
}
