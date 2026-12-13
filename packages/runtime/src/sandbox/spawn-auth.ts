/**
 * In-memory record of the auth a sandbox session was SPAWNED with, so that
 * `restartAgentSession` can hand the box's own `agent_start` the same auth
 * (or the same absence of it) instead of re-deriving one from the
 * descriptor's `auth.mode` echo (issue #3071).
 *
 * Only the case the spawn did NOT resolve auth on the host is recorded: the
 * box daemon resolved (or was handed, via `agent_start.auth`) its credential
 * itself. The value is the exact `auth` the spawn forwarded to the box, or
 * `undefined` for a spawn that forwarded none (opencode free models, a box
 * with ambient credentials).
 *
 * Secrets: this map holds process memory only. Nothing here is written to
 * disk, to the session descriptor or to any log; the descriptor keeps its
 * existing mode-only `auth` echo. The cost is that a daemon restart forgets
 * the entry. A restart without a record then sends the box no explicit auth
 * when the spawn did not resolve auth on the host (see session-restart-core),
 * so the box resolves its own ambient credential.
 *
 * Lifetime: the record is dropped when the session is forgotten for good
 * (`retireRow(..., "forgotten")` in sessions.ts). It is kept while the session
 * is merely exited, killed or archived, because restart needs it then.
 */
import type { DefaultsAdapterAuthConfig } from "../config/spawn-defaults.js"

export interface SandboxSpawnAuthRecord {
  /** The `auth` the spawn forwarded to the box, absent when it forwarded none. */
  auth?: DefaultsAdapterAuthConfig
}

const records = new Map<string, SandboxSpawnAuthRecord>()

export function recordSandboxSpawnAuth(sessionId: string, auth: DefaultsAdapterAuthConfig | undefined): void {
  records.set(sessionId, auth ? { auth } : {})
}

export function getSandboxSpawnAuth(sessionId: string): SandboxSpawnAuthRecord | undefined {
  return records.get(sessionId)
}

/** Carry the record to the restarted session's id and drop the dead one's. */
export function moveSandboxSpawnAuth(fromId: string, toId: string, rec: SandboxSpawnAuthRecord | undefined = records.get(fromId)): void {
  if (!rec) return
  records.set(toId, rec)
  if (fromId !== toId) records.delete(fromId)
}

export function forgetSandboxSpawnAuth(sessionId: string): void {
  records.delete(sessionId)
}
