import { spawningCallerContext } from "../../spawn/caller-context.js"
import { effectiveToolLists } from "./restrictions.js"
import type { ToolLists } from "../tool-subset.js"
import type { SessionToolRestrictions } from "./types.js"

/** Matches no tool name: an allowlist nothing survives must not read as "no allowlist". */
const NO_TOOL = "\u0000no-tool-admitted"

/** The `mcpServerFactory` signature (index.ts), argument for argument. */
export type McpServerFactory<R> = (
  denyTools?: ReadonlySet<string>,
  callerSessionId?: string,
  origin?: string,
  deferred?: boolean,
  allowTools?: ReadonlySet<string>,
  surface?: string,
  credentialSessionId?: string,
  profile?: readonly string[],
  requestBaseUrl?: string,
  appCallToken?: string,
) => R

/**
 * Wrap the `/mcp` server factory so a request from a resolved caller session
 * gets the restrictions recorded for that session on top of its URL's
 * `?denyTools=` / `?allowTools=`. The caller is the one the gateway already
 * resolved (a claimed id with no token included: restrictions only reduce),
 * and the session a verified token proved when it is there too.
 * A session still starting has no descriptor yet; its spawn staged them.
 * No caller, or none recorded: the factory runs with its arguments unchanged.
 */
export function withSessionRestrictions<R>(
  factory: McpServerFactory<R>,
  sessions: { get(id: string): { toolRestrictions?: SessionToolRestrictions } | undefined },
): McpServerFactory<R> {
  const recordedFor = (id: string) => (sessions.get(id) ?? spawningCallerContext(id))?.toolRestrictions
  return (denyTools, callerSessionId, origin, deferred, allowTools, surface, credentialSessionId, profile, requestBaseUrl, appCallToken) => {
    const records = [...new Set([callerSessionId, credentialSessionId].filter((id): id is string => id !== undefined))]
      .map(recordedFor)
      .filter((r): r is SessionToolRestrictions => r !== undefined)
    let lists: ToolLists = { denyTools, allowTools }
    for (const record of records) lists = effectiveToolLists(lists, record)
    // A recorded profile outranks the daemon-wide default profile, as a `?profile=` query does; the
    // allowlist above already keeps it from widening a URL that names another one.
    const recordedProfile = records.find(r => r.profile)?.profile
    return factory(
      lists.denyTools,
      callerSessionId,
      origin,
      deferred,
      lists.allowTools?.size === 0 ? new Set([NO_TOOL]) : lists.allowTools,
      surface,
      credentialSessionId,
      profile ?? recordedProfile?.split(","),
      requestBaseUrl,
      appCallToken,
    )
  }
}
