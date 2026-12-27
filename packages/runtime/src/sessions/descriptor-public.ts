/**
 * Outward projection of a `SessionDescriptor` — the one shape every MCP tool
 * result and HTTP JSON body serves. Lives in its own module so both
 * `session-tools.ts` and `http-server.ts` (which session-tools imports) can
 * share it without an import cycle.
 *
 * The registry keeps the real descriptor (persisted as is, and re-read by
 * restart / continue-fresh to re-mount the same servers); only the copy that
 * crosses the tool or HTTP boundary is narrowed here.
 */

import type { AcpMcpServer } from "@agentproto/acp"
import { redactOrchestratorScopeRef } from "../orchestration/orchestrator-scope-ref.js"
import type { SessionDescriptor } from "./types.js"
import { projectSessionSpeed, type SessionSpeed } from "../accounts/usage.js"

/** Stand-in for a redacted mount `env` / `headers` value. */
export const REDACTED_MOUNT_VALUE = "[redacted]"

const redactValues = (record: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.keys(record).map(key => [key, REDACTED_MOUNT_VALUE]))

/** `mcpServers` with every secret-bearing facet blanked: `env` and `headers`
 *  keep their keys but not their values (a mount routinely carries a bearer
 *  token in either), and an `/mcp/orchestrator` ref loses its scope-token.
 *  Returns new objects; the input is never mutated. */
export function redactMcpServers(servers: readonly AcpMcpServer[]): AcpMcpServer[] {
  return servers.map(server => ({
    ...server,
    ...(server.ref !== undefined ? { ref: redactOrchestratorScopeRef(server.ref) } : {}),
    ...(server.env !== undefined ? { env: redactValues(server.env) } : {}),
    ...(server.headers !== undefined ? { headers: redactValues(server.headers) } : {}),
  }))
}

/** A descriptor (or any row built on one) with its `mcpServers` redacted.
 *  Every other field is passed through untouched. */
export function redactSessionMounts<T extends { mcpServers?: AcpMcpServer[] }>(session: T): T {
  if (!session.mcpServers) return session
  return { ...session, mcpServers: redactMcpServers(session.mcpServers) }
}

/** Public descriptor projection. Resume environment (`ptyResumeEnv`) is
 * required by the registry to reattach native PTYs, but must never cross the
 * tool boundary. The AGENT.md system-prompt text (`appendSystemPrompt`) is
 * kept for restart re-application only and is not echoed either, nor is the
 * pid stamp (`pidIdentity`), which only serves the liveness probe. Mount
 * secrets are redacted (see `redactMcpServers`). */
export function publicSessionDescriptor(
  session: SessionDescriptor,
): Omit<SessionDescriptor, "ptyResumeEnv" | "appendSystemPrompt" | "pidIdentity"> {
  const {
    ptyResumeEnv: _privateResumeEnv,
    appendSystemPrompt: _privateSystemPrompt,
    pidIdentity: _pidIdentity,
    ...publicDescriptor
  } = session
  return redactSessionMounts(publicDescriptor)
}

/**
 * The public descriptor plus the session's derived throughput block, when the
 * daemon timed any of its turns. `speed` is not a descriptor field — it is
 * computed from the cumulative timing counters, so a session recorded before
 * those existed carries none, and an untimed row never claims 0 tokens/s.
 *
 * Kept here rather than in a caller so the REST list and anything else serving
 * a row agree on the shape.
 */
export function publicSessionRow(
  session: SessionDescriptor,
): Omit<SessionDescriptor, "ptyResumeEnv" | "appendSystemPrompt" | "pidIdentity"> & {
  speed?: SessionSpeed
} {
  const row = publicSessionDescriptor(session)
  const speed = projectSessionSpeed(session)
  return speed !== undefined ? { ...row, speed } : row
}
