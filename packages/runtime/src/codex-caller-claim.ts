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
 * only when each step back to the oldest row is a resume that was also declared
 * as a succession (`resumedFrom` one way, `succeededBy` the other), and no
 * ended row, archived or not, still has its process: an old bridge would
 * otherwise speak for the new session. Any doubt leaves the claim external.
 *
 * Like every bare claim this is an attribution, not a proof: the thread id says
 * nothing about which process sent it.
 */

import { isLiveSession } from "./orchestration/lineage-handover.js"
import type { SessionDescriptor } from "./sessions/types.js"
import { isPidAlive } from "./tunnels/process-identity.js"

type ThreadRow = Pick<
  SessionDescriptor,
  "id" | "adapterSessionId" | "harness" | "status" | "pid" | "archived" | "resumedFrom" | "succeededBy"
>

const CODEX_CLAIM = /^codex:([A-Za-z0-9._:-]{1,122})$/

export function resolveCodexThreadClaim(
  claim: string | undefined,
  sessions: { list(opts?: { includeArchived?: boolean }): readonly ThreadRow[] } | undefined,
): string | undefined {
  if (!claim || !sessions) return claim
  const thread = CODEX_CLAIM.exec(claim)?.[1]
  if (!thread) return claim
  const rows = sessions
    .list({ includeArchived: true })
    .filter((s) => s.adapterSessionId === thread && s.harness === "codex")
  const visible = rows.filter((s) => !s.archived)
  // One session on the thread owns it; anything unclear stays external.
  const owner = visible.length === 1 ? visible[0]! : successorOf(visible, rows)
  if (!owner || rows.some((s) => s !== owner && processRemains(s))) return claim
  return owner.id
}

/** The one live row, if every other visible row is one it replaced, step by step. */
function successorOf(visible: readonly ThreadRow[], rows: readonly ThreadRow[]): ThreadRow | undefined {
  const live = visible.filter(isLiveSession)
  if (live.length !== 1) return undefined
  const replaced = new Set<ThreadRow>()
  let step: ThreadRow | undefined = live[0]!
  while (step && !replaced.has(step)) {
    replaced.add(step)
    const { id, resumedFrom }: ThreadRow = step
    step = rows.find((s) => s.id === resumedFrom && s.succeededBy === id)
  }
  return visible.every((s) => replaced.has(s)) ? live[0] : undefined
}

/** A row is marked ended before its process has stopped. */
const processRemains = (row: ThreadRow): boolean => typeof row.pid === "number" && row.pid > 0 && isPidAlive(row.pid)
