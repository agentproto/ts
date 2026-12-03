/**
 * Harness-specific MCP surface selection for Google Antigravity (`agy acp`).
 *
 * Kept in its own dependency-free module (no imports) so `session-spawn.ts`
 * can ask "is this an Antigravity spawn?" without importing `tool-profiles.ts`
 * — that module pulls in the orchestrator gateway and the whole tool registry,
 * which would create an import cycle (and break suites that mock
 * `orchestrator-gateway.js`) when read from the spawn path.
 */

/** Harness slug whose CLI (`agy acp`) prunes a large MCP tool surface. */
export const ANTIGRAVITY_HARNESS_SLUG = "antigravity"

/** The named profile (`tool-profiles.ts`) an Antigravity spawn mounts. */
export const ANTIGRAVITY_PROFILE = "antigravity" as const

/**
 * The MCP surface profile an Antigravity spawn should mount, or `undefined`
 * for every other harness (and for a sandbox spawn, which mounts its own box
 * daemon rather than this host's `/mcp`). Pure, so the selection is
 * unit-tested without spawning a session — `session-spawn.ts` applies it to
 * the self-mount URL.
 */
export function antigravitySurfaceProfile(
  adapter: string,
  sandbox: unknown,
): typeof ANTIGRAVITY_PROFILE | undefined {
  return adapter === ANTIGRAVITY_HARNESS_SLUG && sandbox === undefined
    ? ANTIGRAVITY_PROFILE
    : undefined
}
