/**
 * A stdio MCP bridge dialed by a daemon-spawned codex session cannot see the
 * daemon session id: it stamps the caller as `codex:<thread>` (the codex
 * thread id, which is the session's ACP `adapterSessionId`). The daemon knows
 * that session, so the claim is rewritten to the daemon session id; otherwise
 * the call is attributed to an unknown external row (no node scope, and
 * `message_parent` finds no parent).
 *
 * A restart resumes the same thread under a new session id and keeps the old
 * row, so both carry the thread. The claim goes to the one live session only
 * when every other row of the thread, archived or not, is one it replaced by a
 * restart (`restartOf`, written once by the restart itself: the links on the old
 * row can be rewritten later), and none still has its process: an old bridge
 * would otherwise speak for the new session. Any doubt leaves it external.
 *
 * Like every bare claim this is an attribution, not a proof: the thread id says
 * nothing about which process sent it.
 */

import { isLiveSession } from "./orchestration/lineage-handover.js"
import type { SessionDescriptor } from "./sessions/types.js"
import { isPidAlive } from "./tunnels/process-identity.js"

type ThreadRow = Pick<
  SessionDescriptor,
  "id" | "adapterSessionId" | "harness" | "status" | "pid" | "archived" | "resumedFrom" | "restartOf"
>

const CODEX_CLAIM = /^codex:([A-Za-z0-9._:-]{1,122})$/

export function resolveCodexThreadClaim(
  claim: string | undefined,
  sessions: { list(opts?: { includeArchived?: boolean }): readonly ThreadRow[] } | undefined,
): string | undefined {
  if (!claim || !sessions) return claim
  const thread = CODEX_CLAIM.exec(claim)?.[1]
  if (!thread) return claim
  const all = sessions.list({ includeArchived: true })
  const rows = all.filter((s) => s.adapterSessionId === thread && s.harness === "codex")
  const visible = rows.filter((s) => !s.archived)
  // One session on the thread owns it; anything unclear stays external.
  const owner = visible.length === 1 ? visible[0]! : endOfLine(visible.filter(isLiveSession), rows, all)
  if (!owner || rows.some((s) => s !== owner && processRemains(s))) return claim
  return owner.id
}

/** The one live row, if its restarts lead back through every row of the thread to the first one. */
function endOfLine(
  live: readonly ThreadRow[],
  rows: readonly ThreadRow[],
  all: readonly ThreadRow[],
): ThreadRow | undefined {
  if (live.length !== 1) return undefined
  const complete = (): ThreadRow | undefined => (line.size === rows.length ? live[0] : undefined)
  const line = new Set<ThreadRow>()
  let step: ThreadRow | undefined = live[0]!
  while (step && !line.has(step)) {
    line.add(step)
    if (step.resumedFrom === undefined) return complete()
    const { resumedFrom, restartOf }: ThreadRow = step
    if (resumedFrom !== restartOf) return undefined
    step = all.find((s) => s.id === restartOf)
    // Restarted with a new conversation: the thread starts at the last row seen.
    if (step && !rows.includes(step)) return complete()
  }
  return undefined
}

/** A row is marked ended before its process has stopped. */
const processRemains = (row: ThreadRow): boolean => typeof row.pid === "number" && row.pid > 0 && isPidAlive(row.pid)
