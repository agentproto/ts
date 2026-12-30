/**
 * A stdio MCP bridge dialed by a daemon-spawned codex session cannot see the
 * daemon session id: it stamps the caller as `codex:<thread>` (the codex
 * thread id, which is the session's ACP `adapterSessionId`). The daemon knows
 * that session, so the claim is rewritten to the daemon session id; otherwise
 * the call is attributed to an unknown external row (no node scope, and
 * `message_parent` finds no parent).
 *
 * A restart resumes the same thread under a new session id and keeps the old
 * row, so both carry the thread. The claim goes to one session only when:
 *   - every other row of the thread, archived or cold included, has a recorded
 *     process that is known to be gone: an old bridge would otherwise speak for
 *     the new session;
 *   - if it follows other rows of the thread, it replaced each of them by a
 *     restart, and nothing else continued them (`restartOf` on the new row,
 *     `continuedTo` on the old one). A deleted branch still shows in these links.
 * Any doubt leaves it external.
 *
 * Like every bare claim this is an attribution, not a proof: the thread id says
 * nothing about which process sent it.
 */

import { isLiveSession } from "./orchestration/lineage-handover.js"
import { isPidReused } from "./sessions/pid-identity.js"
import type { SessionDescriptor } from "./sessions/types.js"
import { isPidAlive } from "./tunnels/process-identity.js"

type ThreadRow = Pick<
  SessionDescriptor,
  | "id"
  | "adapterSessionId"
  | "harness"
  | "adapterSlug"
  | "status"
  | "pid"
  | "pidIdentity"
  | "archived"
  | "resumedFrom"
  | "restartOf"
  | "continuedTo"
>
interface ClaimSessions {
  recordedRows(): { readonly hot: readonly ThreadRow[]; readonly cold: readonly ThreadRow[] }
}

const CODEX_CLAIM = /^codex:([A-Za-z0-9._:-]{1,122})$/

export function resolveCodexThreadClaim(
  claim: string | undefined,
  sessions: ClaimSessions | undefined,
): string | undefined {
  if (!claim || !sessions) return claim
  const thread = CODEX_CLAIM.exec(claim)?.[1]
  if (!thread) return claim
  const { hot, cold } = sessions.recordedRows()
  // Old cold rows carry only `adapterSlug`.
  const onThread = (s: ThreadRow): boolean =>
    s.adapterSessionId === thread && (s.harness ?? s.adapterSlug) === "codex"
  const visible = hot.filter((s) => onThread(s) && !s.archived)
  const candidates = visible.length === 1 ? visible : visible.filter(isLiveSession)
  if (candidates.length !== 1) return claim
  const owner = candidates[0]!
  const all = [...hot, ...cold]
  const rows = all.filter(onThread)
  if (rows.some((s) => s !== owner && !hasStopped(s))) return claim
  // The only visible row, following none of the others, owns the thread.
  const alone = visible.length === 1 && !rows.some((s) => s.id === owner.resumedFrom)
  return alone || replacedAll(owner, rows, all) ? owner.id : claim
}

/** True if the restarts of `last` lead back through every row of the thread to the first one. */
function replacedAll(last: ThreadRow, rows: readonly ThreadRow[], all: readonly ThreadRow[]): boolean {
  const line = new Set<ThreadRow>()
  let step = last
  while (!line.has(step)) {
    line.add(step)
    if (step.resumedFrom === undefined) return line.size === rows.length
    const next: ThreadRow = step
    const previous = all.find((s) => s.id === next.restartOf)
    if (!previous || next.resumedFrom !== previous.id || previous.continuedTo !== next.id) return false
    // Restarted with a new conversation: the thread starts at the last row seen.
    if (!rows.includes(previous)) return line.size === rows.length
    step = previous
  }
  return false
}

/** A row is marked ended before its process has stopped, so only its recorded process tells. */
const hasStopped = ({ pid, pidIdentity }: ThreadRow): boolean =>
  typeof pid === "number" && pid > 0 && (!isPidAlive(pid) || isPidReused(pid, pidIdentity))
