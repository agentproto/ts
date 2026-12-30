/**
 * A stdio MCP bridge dialed by a daemon-spawned codex session cannot see the
 * daemon session id: it stamps the caller as `codex:<thread>` (the codex
 * thread id, which is the session's ACP `adapterSessionId`). The daemon knows
 * that session, so the claim is rewritten to the daemon session id; otherwise
 * the call is attributed to an unknown external row (no node scope, and
 * `message_parent` finds no parent).
 *
 * A restart resumes the same thread under a new session id and keeps the old
 * row, so both carry the thread. The replaced row has ended and cannot be the
 * caller: it is set aside, and the claim goes to the session that took over.
 */

import { isLiveSession } from "./orchestration/lineage-handover.js"
import type { SessionDescriptor } from "./sessions/types.js"

type ThreadRow = Pick<
  SessionDescriptor,
  "id" | "adapterSessionId" | "harness" | "status" | "resumedFrom" | "succeededBy" | "continuedTo"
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
  const owners = matches.length > 1 ? matches.filter((s) => !wasReplaced(s, matches)) : matches
  // Exactly one daemon session owns the thread; anything else stays external.
  return owners.length === 1 ? owners[0]!.id : claim
}

/** `row` has ended and another session recorded that it took over. */
function wasReplaced(row: ThreadRow, matches: readonly ThreadRow[]): boolean {
  if (isLiveSession(row)) return false
  return (
    row.succeededBy !== undefined ||
    row.continuedTo !== undefined ||
    matches.some((s) => s.id !== row.id && s.resumedFrom === row.id)
  )
}
