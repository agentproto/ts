/**
 * follow-turn-memory: the turn-related facts the follow triage reads.
 *
 * Two questions the event itself cannot answer:
 *  - was this turn-end followed by a NEW turn of the same session?
 *    ({@link supersededByNewTurn}, rule `empty-turn-end`);
 *  - was the follower already told about the session's LAST turn?
 *    ({@link FollowTurnMemory.toldLastTurn}, rule `exit-after-turn-end`).
 *
 * The memory is in-process and bounded: it is lost on a daemon restart, and
 * a missing record always answers "not told" (the exit then wakes as before).
 */

import type { TriageEvent } from "./follow-triage.js"

/** The slice of a batch entry these facts read. */
export interface FollowTurnEntry {
  sessionId: string
  event: string
  ts: string
}

/** Upper bound of each map; the oldest record is evicted first. */
export const FOLLOW_TURN_MEMORY_MAX = 5_000

/** Was this turn-end followed by a NEW turn of the same session? True when a
 *  later turn-end of the same session is already in the batch, or when the
 *  session is busy again (a new turn is in flight). */
export function supersededByNewTurn(
  event: TriageEvent,
  entries: readonly FollowTurnEntry[],
  busy: boolean,
): boolean {
  const evAt = Date.parse(event.ts)
  for (const entry of entries) {
    if (entry.sessionId !== event.sessionId) continue
    if (entry.event !== "turn-end") continue
    const at = Date.parse(entry.ts)
    if (Number.isFinite(evAt) && Number.isFinite(at) && at > evAt) return true
  }
  return busy
}

export interface FollowTurnMemory {
  /** A turn of `sessionId` started at `ts`. */
  noteTurnStart(sessionId: string, ts: string): void
  /** These entries went through `follower`'s follow: delivered in a digest,
   *  or downgraded / dropped by triage. Only `turn-end` entries are kept. */
  noteTold(follower: string, entries: readonly FollowTurnEntry[]): void
  /** For an `exited` event: did a turn-end of that session already go through
   *  the follower's follow (earlier, or in the batch being flushed), with no
   *  new turn of the session started after it? */
  toldLastTurn(event: TriageEvent, entries: readonly FollowTurnEntry[]): boolean
  clear(): void
}

/** Insert at the newest end, evicting the oldest record past `max`. */
function remember(map: Map<string, number>, key: string, value: number, max: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) map.delete(map.keys().next().value as string)
}

export function createFollowTurnMemory(max: number = FOLLOW_TURN_MEMORY_MAX): FollowTurnMemory {
  /** session id → epoch ms of its latest turn start. */
  const started = new Map<string, number>()
  /** `<follower>\0<session>` → epoch ms of the latest turn-end the follower
   *  was told about. */
  const told = new Map<string, number>()
  const toldKey = (follower: string, sessionId: string): string => `${follower}\u0000${sessionId}`

  return {
    noteTurnStart(sessionId, ts) {
      const at = Date.parse(ts)
      if (Number.isFinite(at)) remember(started, sessionId, at, max)
    },
    noteTold(follower, entries) {
      for (const entry of entries) {
        if (entry.event !== "turn-end") continue
        const at = Date.parse(entry.ts)
        if (!Number.isFinite(at)) continue
        const key = toldKey(follower, entry.sessionId)
        remember(told, key, Math.max(at, told.get(key) ?? at), max)
      }
    },
    toldLastTurn(event, entries) {
      const exitAt = Date.parse(event.ts)
      let toldAt = told.get(toldKey(event.follower, event.sessionId))
      // A turn-end riding in the same batch as the exit goes through the
      // follow with it.
      for (const entry of entries) {
        if (entry.sessionId !== event.sessionId || entry.event !== "turn-end") continue
        const at = Date.parse(entry.ts)
        if (!Number.isFinite(at) || (Number.isFinite(exitAt) && at > exitAt)) continue
        if (toldAt === undefined || at > toldAt) toldAt = at
      }
      if (toldAt === undefined) return false
      // A turn that started at or after the turn-end the follower heard about
      // is a turn it knows nothing of. The comparison is strict on purpose: a
      // start in the same millisecond as that turn-end counts as a new turn.
      const startedAt = started.get(event.sessionId)
      return startedAt === undefined || startedAt < toldAt
    },
    clear() {
      started.clear()
      told.clear()
    },
  }
}
