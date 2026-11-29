/**
 * A stdio MCP bridge dialed by a daemon-spawned codex session cannot see the
 * daemon session id: it stamps the caller as `codex:<thread>` (the codex
 * thread id, which is the session's ACP `adapterSessionId`). The daemon knows
 * that session, so the claim is rewritten to the daemon session id; otherwise
 * the call is attributed to an unknown external row (no node scope, and
 * `message_parent` finds no parent).
 */

import type { SessionDescriptor } from "./sessions.js"

const CODEX_CLAIM = /^codex:([A-Za-z0-9._-]{1,122})$/

export function resolveCodexThreadClaim(
  claim: string | undefined,
  sessions: { list(): readonly Pick<SessionDescriptor, "id" | "adapterSessionId" | "command">[] } | undefined,
): string | undefined {
  if (!claim || !sessions) return claim
  const thread = CODEX_CLAIM.exec(claim)?.[1]
  if (!thread) return claim
  const matches = sessions
    .list()
    .filter((s) => s.adapterSessionId === thread && /codex/i.test(s.command ?? ""))
  // Exactly one daemon session owns the thread; anything else stays external.
  return matches.length === 1 ? matches[0]!.id : claim
}
