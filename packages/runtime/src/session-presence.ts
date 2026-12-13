/**
 * DASHBOARD-level session-presence triage, as a facade over the pure
 * classifier in `session-status.ts`. The classification (`presenceFor`,
 * `inAttentionGrace`, the types and constants) lives there so a browser can
 * import it; this entry keeps the one part that needs Node,
 * `resolveAttentionDelaySec`, which reads config and the environment.
 *
 * Existing callers import from `@agentproto/runtime/session-presence`
 * unchanged. See `session-status.ts` for the state definitions.
 */

import { loadConfig } from "./config/config.js"
import { ATTENTION_DELAY_ENV, DEFAULT_ATTENTION_DELAY_SEC } from "./session-status.js"

export * from "./session-status.js"

/**
 * Resolve the effective grace window: env > config field > default. Mirrors
 * `loadWorktreeIsolation`'s precedence and "never throws / unreadable config
 * falls through to the default" discipline (`worktree-isolation.ts`).
 */
export async function resolveAttentionDelaySec(
  loadCfg: () => Promise<{ sessions?: { attentionDelaySec?: number } }> = loadConfig,
): Promise<number> {
  const fromEnv = Number(process.env[ATTENTION_DELAY_ENV])
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv
  try {
    const cfg = await loadCfg()
    const fromCfg = cfg.sessions?.attentionDelaySec
    if (typeof fromCfg === "number" && Number.isFinite(fromCfg) && fromCfg >= 0) {
      return fromCfg
    }
  } catch {
    // fall through to default
  }
  return DEFAULT_ATTENTION_DELAY_SEC
}