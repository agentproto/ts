import { spawningCallerContext } from "../../spawn/caller-context.js"
import { effectiveToolLists } from "./restrictions.js"
import { NO_TOOL, type ToolLists } from "../tool-subset.js"
import { expandDottedGrants, resolveDottedNames, resolveDottedRecord, warnDottedOptIn, type DottedWarn, type ExposingApp } from "./dotted-names.js"
import { setGrantExpander } from "../tool-deny-refusal.js"
import type { SessionToolRestrictions } from "./types.js"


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
  bareClaim?: boolean,
) => R

/**
 * Wrap the `/mcp` server factory so a request from a resolved caller session
 * gets the restrictions recorded for that session on top of its URL's
 * `?denyTools=` / `?allowTools=`. The caller is the one the gateway already
 * resolved (a claimed id with no token included: restrictions only reduce),
 * and the session a verified token proved when it is there too.
 * A session still starting has no descriptor yet; its spawn staged them.
 * No caller, or none recorded: the factory runs with its arguments unchanged.
 *
 * With `exposed`, a name written with dots in any of those lists is resolved here, at mount time, to the exposed
 * tool it stands for ({@link resolveDottedNames}), before the lists are composed: the URL's and each recorded
 * session's lists are resolved on their own, so a refusal wins whichever way the name was written and an allowlist
 * never widens. Lists with no dotted name never call `exposed.apps`.
 */
export function withSessionRestrictions<R>(
  factory: McpServerFactory<R>,
  sessions: { get(id: string): { toolRestrictions?: SessionToolRestrictions; exposedToolOptIn?: readonly string[] } | undefined },
  exposed?: { apps: () => readonly ExposingApp[]; warn?: DottedWarn },
): McpServerFactory<R> {
  const apps = exposed?.apps ?? (() => [])
  if (exposed) setGrantExpander(grants => expandDottedGrants(grants, apps, exposed.warn))
  const recordedFor = (id: string) => (sessions.get(id) ?? spawningCallerContext(id))?.toolRestrictions
  return (denyTools, callerSessionId, origin, deferred, allowTools, surface, credentialSessionId, profile, requestBaseUrl, appCallToken, bareClaim) => {
    const records = [...new Set([callerSessionId, credentialSessionId].filter((id): id is string => id !== undefined))]
      .map(recordedFor)
      .filter((r): r is SessionToolRestrictions => r !== undefined)
    let lists: ToolLists = {
      denyTools: resolveDottedNames(denyTools, apps, "deny", exposed?.warn),
      allowTools: resolveDottedNames(allowTools, apps, "allow", exposed?.warn),
    }
    for (const record of records) lists = effectiveToolLists(lists, resolveDottedRecord(record, apps, exposed?.warn))
    if (callerSessionId !== undefined) warnDottedOptIn(sessions.get(callerSessionId)?.exposedToolOptIn, apps, exposed?.warn)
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
      bareClaim,
    )
  }
}
