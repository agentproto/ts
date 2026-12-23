import { spawningCallerContext } from "../../spawn/caller-context.js"
import { effectiveToolLists } from "./restrictions.js"
import type { ToolLists } from "../tool-subset.js"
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
 * Positions follow `mcpServerFactory` (index.ts): 0 denyTools, 1 callerSessionId, 4 allowTools, 6 credentialSessionId, 7 profile.
 */
export function withSessionRestrictions<F extends (...args: never[]) => unknown>(
  factory: F,
  sessions: { get(id: string): { toolRestrictions?: SessionToolRestrictions } | undefined },
): F {
  const inner = factory as unknown as (...a: unknown[]) => unknown
  const recordedFor = (id: string | undefined) =>
    id ? (sessions.get(id) ?? spawningCallerContext(id))?.toolRestrictions : undefined
  return ((...args: unknown[]) => {
    // The claimed caller and the session a verified token proved, when both are there.
    const records = [...new Set([args[1], args[6]].filter((id): id is string => typeof id === "string"))]
      .map(recordedFor)
      .filter((r): r is SessionToolRestrictions => r !== undefined)
    if (records.length === 0) return inner(...args)
    let lists: ToolLists = { denyTools: args[0] as ReadonlySet<string> | undefined, allowTools: args[4] as ReadonlySet<string> | undefined }
    for (const record of records) lists = effectiveToolLists(lists, record)
    const next = [...args]
    next[0] = lists.denyTools
    next[4] = lists.allowTools?.size === 0 ? new Set([NO_TOOL]) : lists.allowTools
    // A recorded profile outranks the daemon-wide default profile, as a `?profile=` query does; the
    // allowlist above already keeps it from widening a URL that names another one.
    const profile = records.find(r => r.profile)?.profile
    if (profile && next[7] === undefined) next[7] = profile.split(",")
    return inner(...next)
  }) as unknown as F
}
