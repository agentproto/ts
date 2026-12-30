/**
 * A stdio MCP bridge dialed by a daemon-spawned codex session cannot see the
 * daemon session id: it stamps the caller as `codex:<thread>` (the codex
 * thread id, which is the session's ACP `adapterSessionId`). The daemon knows
 * that session, so the claim is rewritten to the daemon session id; otherwise
 * the call is attributed to an unknown external row (no node scope, and
 * `message_parent` finds no parent).
 *
 * A restart resumes the same thread under a new session id and keeps the old
 * row, so both carry the thread. The claim then goes to the session that took
 * over, only when every other row is one it replaced, step by step, and none of
 * those still has its process: an old bridge would otherwise speak for the new
 * session. Any doubt leaves the claim external.
 *
 * Like every bare claim this is an attribution, not a proof: the thread id says
 * nothing about which process sent it.
 */

import { isLiveSession } from "./orchestration/lineage-handover.js"
import type { SessionDescriptor } from "./sessions/types.js"
import { isPidAlive } from "./tunnels/process-identity.js"

type ThreadRow = Pick<
  SessionDescriptor,
  "id" | "adapterSessionId" | "harness" | "status" | "pid" | "resumedFrom" | "succeededBy" | "continuedTo"
>

const CODEX_CLAIM = /^codex:([A-Za-z0-9._:-]{1,122})$/

export function resolveCodexThreadClaim(
  claim: string | undefined,
  sessions: { list(): readonly ThreadRow[] } | undefined,
): string | undefined {
  if (!claim || !sessions) return claim
  const thread = CODEX_CLAIM.exec(claim)?.[1]
  if (!thread) return claim
  const matches = sessions
    .list()
    .filter((s) => s.adapterSessionId === thread && s.harness === "codex")
  if (matches.length === 1) return matches[0]!.id
  return successorOf(matches)?.id ?? claim
}

/** The one live row, if all the others are gone and lead to it. */
function successorOf(matches: readonly ThreadRow[]): ThreadRow | undefined {
  const live = matches.filter(isLiveSession)
  if (live.length !== 1) return undefined
  const current = live[0]!
  // Ids the current session descends from. A deleted middle row still counts
  // when the rows on both sides name it.
  const line = new Set([current.id])
  for (let grew = true; grew; ) {
    const before = line.size
    for (const row of matches) {
      if (leadsTo(row, line)) line.add(row.id)
      if (line.has(row.id) && row.resumedFrom) line.add(row.resumedFrom)
    }
    grew = line.size > before
  }
  const replaced = matches.filter((row) => row !== current)
  return replaced.every((row) => line.has(row.id) && !processRemains(row)) ? current : undefined
}

const leadsTo = (row: ThreadRow, line: ReadonlySet<string>): boolean =>
  [row.succeededBy, row.continuedTo].some((id) => id !== undefined && line.has(id))

/** An ended row is marked before its process has stopped. */
const processRemains = (row: ThreadRow): boolean => typeof row.pid === "number" && row.pid > 0 && isPidAlive(row.pid)
