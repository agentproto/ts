import { spawningCallerContext } from "../../spawn/caller-context.js"
import { effectiveToolLists } from "./restrictions.js"
import type { SessionToolRestrictions } from "./types.js"

/** Matches no tool name: an allowlist nothing survives must not read as "no allowlist". */
const NO_TOOL = "\u0000no-tool-admitted"

/**
 * Wrap the `/mcp` server factory so a request from a resolved caller session
 * gets the restrictions recorded for that session on top of its URL's
 * `?denyTools=` / `?allowTools=`. The caller is the one the gateway already
 * resolved (a claimed id with no token included: restrictions only reduce).
 * A session still starting has no descriptor yet; its spawn staged them.
 * No caller, or none recorded: the factory runs with its arguments unchanged.
 *
 * Positions follow `mcpServerFactory` (index.ts): 0 denyTools, 1 callerSessionId, 4 allowTools.
 */
export function withSessionRestrictions<F extends (...args: never[]) => unknown>(
  factory: F,
  sessions: { get(id: string): { toolRestrictions?: SessionToolRestrictions } | undefined },
): F {
  const inner = factory as unknown as (...a: unknown[]) => unknown
  return ((...args: unknown[]) => {
    const callerId = args[1] as string | undefined
    const recorded = callerId ? (sessions.get(callerId) ?? spawningCallerContext(callerId))?.toolRestrictions : undefined
    if (!recorded) return inner(...args)
    const lists = effectiveToolLists(
      { denyTools: args[0] as ReadonlySet<string> | undefined, allowTools: args[4] as ReadonlySet<string> | undefined },
      recorded,
    )
    const next = [...args]
    next[0] = lists.denyTools
    next[4] = lists.allowTools?.size === 0 ? new Set([NO_TOOL]) : lists.allowTools
    return inner(...next)
  }) as unknown as F
}
