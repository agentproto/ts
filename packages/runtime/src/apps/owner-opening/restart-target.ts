/**
 * What a session restart asked from the owner's page may start. Restarting an agent session brings an agent session back; a terminal is not
 * started from the page, whatever the arguments say and whatever the session was.
 */

import { decideRestartStrategy, type RestartCandidate } from "../../lifecycle/resume-strategies.js"
import { archivedInclusiveRegistry, resolveSessionRef } from "../../sessions/ref.js"
import type { SessionsRegistry } from "../../sessions/sessions.js"

export type RestartRows = { get(id: string): (RestartCandidate & { kind?: string }) | undefined; list?: (opts?: { includeArchived?: boolean }) => unknown[] }

/** True when the call must be refused: it asks for a terminal, or the session it names is not an agent session or would come back as one. */
export function restartWouldStartTerminal(sessions: RestartRows | undefined, args: Record<string, unknown>): boolean {
  if (args.preferNativeTerminal !== undefined && args.preferNativeTerminal !== false) return true
  if (sessions === undefined) return true
  const ref = {
    ...(typeof args.sessionId === "string" ? { sessionId: args.sessionId } : {}),
    ...(typeof args.idOrName === "string" ? { idOrName: args.idOrName } : {}),
  }
  const resolved = typeof sessions.list === "function"
    ? resolveSessionRef(archivedInclusiveRegistry(sessions as unknown as Pick<SessionsRegistry, "get" | "list">), ref)
    : (ref.sessionId ?? ref.idOrName) !== undefined && sessions.get((ref.sessionId ?? ref.idOrName)!) !== undefined ? { ok: true as const, id: (ref.sessionId ?? ref.idOrName)! } : { ok: false as const }
  // A name that matches no session starts nothing: the tool says so itself. Records that cannot list sessions cannot say what a name is.
  if (!resolved.ok) return typeof sessions.list !== "function" && args.idOrName !== undefined
  const row = sessions.get(resolved.id)
  if (row === undefined) return false
  if (row.kind !== "agent-cli") return true
  return decideRestartStrategy(row, { preferNativeTerminal: false }).kind !== "agent"
}
