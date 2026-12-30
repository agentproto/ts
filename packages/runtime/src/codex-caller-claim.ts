/**
 * A stdio MCP bridge dialed by a daemon-spawned codex session cannot see the
 * daemon session id: it stamps the caller as `codex:<thread>` (the codex
 * thread id, which is the session's ACP `adapterSessionId`). The daemon knows
 * that session, so the claim is rewritten to the daemon session id; otherwise
 * the call is attributed to an unknown external row (no node scope, and
 * `message_parent` finds no parent).
 *
 * A restart resumes the same thread under a new session id and keeps the old
 * row, so both carry the thread. The claim goes to the session that took over
 * only when the whole line is known and has no branch: each step back to the
 * first session is a resume that was also declared as the succession, and every
 * row of the thread, archived or not, is on that line. No ended row may still
 * have its process: an old bridge would otherwise speak for the new session.
 * Any doubt leaves the claim external.
 *
 * Like every bare claim this is an attribution, not a proof: the thread id says
 * nothing about which process sent it.
 */

import { isLiveSession } from "./orchestration/lineage-handover.js"
import type { SessionDescriptor } from "./sessions/types.js"
import { isPidAlive } from "./tunnels/process-identity.js"

type ThreadRow = Pick<
  SessionDescriptor,
  "id" | "adapterSessionId" | "harness" | "status" | "pid" | "archived" | "resumedFrom" | "succeededBy" | "continuedTo"
>

interface ThreadRows {
  list(opts?: { includeArchived?: boolean }): readonly ThreadRow[]
  get(id: string): ThreadRow | undefined
}

const CODEX_CLAIM = /^codex:([A-Za-z0-9._:-]{1,122})$/

export function resolveCodexThreadClaim(
  claim: string | undefined,
  sessions: ThreadRows | undefined,
): string | undefined {
  if (!claim || !sessions) return claim
  const thread = CODEX_CLAIM.exec(claim)?.[1]
  if (!thread) return claim
  const rows = sessions
    .list({ includeArchived: true })
    .filter((s) => s.adapterSessionId === thread && s.harness === "codex")
  const visible = rows.filter((s) => !s.archived)
  // One session on the thread owns it; anything unclear stays external.
  if (visible.length === 1) return othersGone(visible[0]!, rows) ? visible[0]!.id : claim
  const live = visible.filter(isLiveSession)
  if (live.length !== 1) return claim
  const line = lineOf(live[0]!, thread, sessions)
  const clear = line !== undefined && rows.every((s) => line.has(s.id)) && othersGone(live[0]!, line.values())
  return clear ? live[0]!.id : claim
}

/** `row` and every session it replaced on `thread`, or undefined when a step is missing or not declared. */
function lineOf(row: ThreadRow, thread: string, sessions: ThreadRows): Map<string, ThreadRow> | undefined {
  const line = new Map([[row.id, row]])
  for (let next = row; next.resumedFrom !== undefined; ) {
    const prev = sessions.get(next.resumedFrom)
    if (!prev || line.has(prev.id)) return undefined
    if (prev.adapterSessionId !== thread) break // the thread starts here
    if (prev.succeededBy !== next.id || (prev.continuedTo ?? next.id) !== next.id) return undefined
    line.set(prev.id, prev)
    next = prev
  }
  return line
}

const othersGone = (owner: ThreadRow, rows: Iterable<ThreadRow>): boolean =>
  [...rows].every((s) => s.id === owner.id || !processRemains(s))

/** A row is marked ended before its process has stopped. */
const processRemains = (row: ThreadRow): boolean => typeof row.pid === "number" && row.pid > 0 && isPidAlive(row.pid)
