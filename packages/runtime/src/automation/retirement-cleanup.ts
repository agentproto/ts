/**
 * Keeps follows and session-targeted sentinels from pointing at a retired
 * session. On retirement:
 *   - with a successor (`continuedTo`, followed transitively) every follow
 *     whose follower is the retired row, and every sentinel targeting it, is
 *     re-pointed at the successor;
 *   - a FORGOTTEN row (removed from the registry; `DELETE /sessions/:id`, gc
 *     with `forget`) with no successor can never be written to again, so its
 *     follows are deleted and its sentinels cancelled;
 *   - an archived or `killed` row with no successor is left alone HERE:
 *     `kill` emits the retirement event before `retireSession` stamps
 *     `continuedTo`, and archive is reversible. {@link sweepWiringLifecycle}
 *     is the terminal pass that removes such lingering wiring on boot and
 *     periodically, mirroring the cron scheduler's owner lifecycle.
 * A `permanent` follow is never removed by either pass and never expires: with
 * no live successor it stays on its retired follower, its digests parked in
 * `follows-parked.jsonl`; when a successor appears it is re-pointed and the
 * parked digests are handed over (`replayFollowParked`).
 */

import "../sentinel-platform.js"

import type { SentinelStore } from "@agentproto/sentinel"
import type { SessionFollowStore } from "../orchestration/session-follow-store.js"
import { isExpiresAtReached } from "../expires-at.js"
import { isRetired, resolveSuccessor } from "./session-retirement.js"
import type { SessionsRegistry } from "../sessions/types.js"

/** Another sentinel already watches one of `subjects` for `targetId`? Every
 * status but `error` counts: an `expired` watch means the target already had
 * (and finished) its own watch of that subject, so a second sentinel moved
 * onto it is a duplicate, not a rescue. `paused` counts on purpose too: the
 * target chose to silence that subject, and moving a live twin onto it would
 * undo that choice. */
function hasWatchFor(
  store: SentinelStore,
  sentinelId: string,
  targetId: string,
  subjects: readonly string[],
): boolean {
  return store
    .list()
    .some(
      s =>
        s.id !== sentinelId &&
        s.status !== "error" &&
        s.spec.target.kind === "session" &&
        s.spec.target.sessionId === targetId &&
        s.spec.match.some(m => subjects.includes(m.subject)),
    )
}

export interface RetirementCleanupDeps {
  /** `peek`, not `get`: only status, lineage and retirement fields are read,
   *  and `get` rebuilds a cross-session index on every call. */
  registry: Pick<SessionsRegistry, "peek" | "onSessionRetired">
  followStore: SessionFollowStore
  sentinelStore: SentinelStore
  /** Provider-side cancel + record removal (`cancelSentinelWatch`). */
  cancelSentinel: (sentinelId: string) => Promise<unknown>
  /** Redeliver follow digests parked for a follower that is alive again.
   *  The sweep runs this BEFORE removing or re-pointing any wiring, so a
   *  digest that was only waiting on a respawn is never cancelled with it. */
  replayFollowParked?: () => Promise<number>
  log?: (line: string) => void
}

/** Redeliver parked digests after a permanent follow moved to a successor. */
async function replayParked(deps: RetirementCleanupDeps, log: (line: string) => void): Promise<void> {
  try {
    const n = (await deps.replayFollowParked?.()) ?? 0
    if (n > 0) log(`[retirement-cleanup] handed ${n} parked follow digest(s) over to the successor`)
  } catch (err) {
    log(`[retirement-cleanup] parked hand-over failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export interface WiringSweepOptions {
  /** Injectable clock (tests). Default `Date.now`. */
  nowMs?: () => number
}

export interface WiringSweepResult {
  followsRemoved: number
  followsRelinked: number
  sentinelsCancelled: number
  sentinelsRelinked: number
}

/**
 * The periodic counterpart to {@link wireRetirementCleanup}: walks every
 * persisted follow/sentinel so wiring whose recipient died before this
 * process started (an orphan from an older daemon) is cleaned up too.
 *
 * Mirrors cron-scheduler's `ownerRetirement`:
 *   - `expiresAt` passed → remove (the bounded backstop);
 *   - recipient row gone → remove;
 *   - recipient retired → relink to a live successor (sentinels: else the
 *     live parent), else remove.
 *
 * Archived rows are included here: unlike the event handler above (which
 * deliberately leaves archive reversible), the sweep is the terminal cleanup
 * pass and runs on boot plus periodically.
 */
export async function sweepWiringLifecycle(
  deps: RetirementCleanupDeps,
  opts: WiringSweepOptions = {},
): Promise<WiringSweepResult> {
  const log = deps.log ?? ((line: string): void => console.warn(line))
  const now = (opts.nowMs ?? Date.now)()
  const result: WiringSweepResult = {
    followsRemoved: 0,
    followsRelinked: 0,
    sentinelsCancelled: 0,
    sentinelsRelinked: 0,
  }

  // Replay first: a parked digest is a pending delivery, not stale wiring.
  if (deps.replayFollowParked) {
    try {
      const replayed = await deps.replayFollowParked()
      if (replayed > 0) log(`[retirement-cleanup] replayed ${replayed} parked follow digest(s)`)
    } catch (err) {
      log(`[retirement-cleanup] follow parked replay failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const liveSuccessor = (id: string): string | undefined => {
    const successor = resolveSuccessor(sid => deps.registry.peek(sid), id)
    if (!successor) return undefined
    const desc = deps.registry.peek(successor)
    return desc && (desc.status === "running" || desc.status === "starting") ? successor : undefined
  }

  const isLive = (id: string | undefined): id is string => {
    const desc = id ? deps.registry.peek(id) : undefined
    return !!desc && !isRetired(desc) && (desc.status === "running" || desc.status === "starting")
  }

  const alreadyWatched = (sentinelId: string, targetId: string, subjects: readonly string[]): boolean =>
    hasWatchFor(deps.sentinelStore, sentinelId, targetId, subjects)

  // A watched (selected) session that was superseded: carry the follow onto
  // its live successor so a restart never silently orphans it.
  for (const follow of deps.followStore.list()) {
    for (const watched of follow.selector.sessionIds ?? []) {
      const wdesc = deps.registry.peek(watched)
      if (!wdesc || !isRetired(wdesc)) continue
      const successor = liveSuccessor(watched)
      if (!successor) continue
      deps.followStore.retargetSelectedSession(watched, successor)
      result.followsRelinked++
      log(`[retirement-cleanup] follow ${follow.id} now watches ${successor} (was ${watched})`)
    }
  }

  let handedOver = false
  for (const follow of deps.followStore.list()) {
    const expired = follow.permanent !== true && isExpiresAtReached(follow.expiresAt, now)
    if (!expired) {
      const desc = deps.registry.peek(follow.follower)
      if (desc && !isRetired(desc)) continue
      const successor = desc ? liveSuccessor(desc.id) : undefined
      if (successor) {
        deps.followStore.setFollower(follow.id, successor)
        result.followsRelinked++
        log(`[retirement-cleanup] follow ${follow.id} re-pointed at ${successor}`)
        if (follow.permanent) handedOver = true
        continue
      }
      if (follow.permanent) {
        log(`[retirement-cleanup] permanent follow ${follow.id} kept: follower ${follow.follower} is gone/retired, digests stay parked`)
        continue
      }
    }
    deps.followStore.remove(follow.id)
    result.followsRemoved++
    log(
      `[retirement-cleanup] removed follow ${follow.id} (${expired ? `expired at ${follow.expiresAt}` : `follower ${follow.follower} is gone/retired`})`,
    )
  }

  // An `untilExit` follow closes on a live exit event, but a follow made on a
  // session that was already dead, or one that outlived a restart, never sees
  // one: close it here once every followed session is over (superseded ones
  // were relinked above; a row that no longer exists counts as over).
  const isOver = (id: string): boolean => {
    const desc = deps.registry.peek(id)
    if (!desc) return true
    return !desc.continuedTo && (desc.status === "exited" || desc.status === "killed" || desc.status === "error")
  }
  for (const follow of deps.followStore.list()) {
    const ids = follow.selector.sessionIds
    if (follow.permanent || follow.untilExit === false || !ids || ids.length === 0 || !ids.every(isOver)) continue
    deps.followStore.remove(follow.id)
    result.followsRemoved++
    log(`[retirement-cleanup] closed follow ${follow.id}: all followed sessions have ended`)
  }

  if (handedOver) await replayParked(deps, log)

  for (const sentinel of deps.sentinelStore.list()) {
    const target = sentinel.spec.target
    const expired = isExpiresAtReached(sentinel.expiresAt, now)
    if (!expired && target.kind === "session") {
      const desc = deps.registry.peek(target.sessionId)
      if (desc && !isRetired(desc)) continue
      // An ended watch (its subject went terminal) delivers nothing more:
      // moving it onto another session would only plant a dead twin of that
      // session's own watch. It is removed with everything else at expiresAt.
      if (desc && sentinel.status === "expired") continue
      // Same rule as the sentinel runtime's dead-session path: successor
      // first, else the live parent; cancel only when neither exists.
      const successor = desc ? (liveSuccessor(desc.id) ?? (isLive(desc.parentSessionId) ? desc.parentSessionId : undefined)) : undefined
      if (successor) {
        // Auto-link gives the parent its own sentinel for this subject; a
        // second watch on the same target would double every notice.
        if (alreadyWatched(sentinel.id, successor, sentinel.spec.match.map(m => m.subject))) {
          await deps.cancelSentinel(sentinel.id).catch(err => {
            log(
              `[retirement-cleanup] failed to cancel duplicate sentinel ${sentinel.id}: ${err instanceof Error ? err.message : String(err)}`,
            )
          })
          result.sentinelsCancelled++
          log(`[retirement-cleanup] cancelled sentinel ${sentinel.id} (duplicate watch for ${successor} already exists)`)
          continue
        }
        deps.sentinelStore.update(sentinel.id, {
          spec: {
            ...sentinel.spec,
            target: { ...target, sessionId: successor },
            ...(sentinel.spec.group !== undefined ? { group: successor } : {}),
          },
        })
        result.sentinelsRelinked++
        log(`[retirement-cleanup] sentinel ${sentinel.id} re-pointed at ${successor}`)
        continue
      }
    } else if (!expired) {
      // Webhook/routine targets have no owning session; only expiry applies.
      continue
    }
    await deps.cancelSentinel(sentinel.id).catch(err => {
      log(
        `[retirement-cleanup] failed to cancel sentinel ${sentinel.id}: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    result.sentinelsCancelled++
    log(
      `[retirement-cleanup] cancelled sentinel ${sentinel.id} (${expired ? `expired at ${sentinel.expiresAt}` : `target ${target.kind === "session" ? target.sessionId : target.kind} is gone/retired`})`,
    )
  }

  return result
}

export function wireRetirementCleanup(deps: RetirementCleanupDeps): () => void {
  const log = deps.log ?? ((line: string): void => console.warn(line))
  return deps.registry.onSessionRetired(ev => {
    const successor = resolveSuccessor(id => deps.registry.peek(id), ev.sessionId) ??
      (ev.continuedTo && deps.registry.peek(ev.continuedTo) ? ev.continuedTo : undefined)
    // With no successor only a FORGOTTEN row is hopeless right here: `kill`
    // emits before `retireSession` stamps `continuedTo`, and archive is
    // reversible, so the periodic sweep below is what retires a lingering
    // archived/stopped row's wiring.
    const hopeless = !successor && ev.cause === "forgotten"
    if (!successor && !hopeless) return
    if (successor) deps.followStore.retargetSelectedSession(ev.sessionId, successor)
    let handedOver = false
    for (const follow of deps.followStore.list({ follower: ev.sessionId })) {
      if (successor) {
        deps.followStore.setFollower(follow.id, successor)
        handedOver ||= follow.permanent === true
      } else if (follow.permanent !== true) deps.followStore.remove(follow.id)
    }
    if (handedOver) void replayParked(deps, log)
    for (const sentinel of deps.sentinelStore.list()) {
      const target = sentinel.spec.target
      if (target.kind !== "session" || target.sessionId !== ev.sessionId) continue
      if (successor && hasWatchFor(deps.sentinelStore, sentinel.id, successor, sentinel.spec.match.map(m => m.subject))) {
        // The successor already watches this subject: re-pointing would make
        // it receive every event twice.
        void deps.cancelSentinel(sentinel.id).catch(err => {
          log(`[retirement-cleanup] failed to cancel duplicate sentinel ${sentinel.id}: ${err instanceof Error ? err.message : String(err)}`)
        })
        continue
      }
      if (successor) {
        deps.sentinelStore.update(sentinel.id, {
          spec: { ...sentinel.spec, target: { ...target, sessionId: successor } },
        })
      } else {
        void deps.cancelSentinel(sentinel.id).catch(err => {
          log(`[retirement-cleanup] failed to cancel sentinel ${sentinel.id}: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    }
  })
}
