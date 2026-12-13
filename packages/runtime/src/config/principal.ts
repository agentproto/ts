/**
 * Who is calling a config write (AIP-46 §Operator-only configuration).
 *
 * A leaf module on purpose: both `config-tools.ts` and the tool-mode MCP
 * tools need it, and neither may import the other (the runtime cycle check
 * forbids it).
 */

/** Who is writing. Absent means the operator (an in-process caller, a test). */
export interface ConfigWriteCaller {
  /** The session a valid session token on the request was minted for. */
  credentialSessionId?: string
  /** The caller's trusted claim (`?callerSessionId=` or the identity header). */
  claimedSessionId?: string
  /** True when `id` is a session the daemon spawned (not an `external` row). */
  isHostSpawned(id: string): boolean
}

/** A session principal: a caller with a valid session token, or one whose
 *  trusted claim names a session the daemon spawned. Anonymous callers, no
 *  claim and an external identifier are the operator. */
export function isSessionPrincipal(caller: ConfigWriteCaller | undefined): boolean {
  if (!caller) return false
  if (caller.credentialSessionId !== undefined) return true
  return caller.claimedSessionId !== undefined && caller.isHostSpawned(caller.claimedSessionId)
}
