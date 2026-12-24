/**
 * The one place that turns "what the daemon recorded for a session" and "what
 * the request's URL asks for" into the lists a gateway applies. Composition:
 * denied names are the UNION, allowed names (and a profile's tool set) the
 * INTERSECTION, so a URL can only narrow a session further, never widen it.
 */

import { parseToolProfileList, resolveToolProfileAllowSet } from "../tool-profiles.js"
import type { ToolLists } from "../tool-subset.js"
import type { SessionToolRestrictions } from "./types.js"

/** `x*` is a prefix entry (the `/mcp` gateway's allowlist rule); anything else is exact. */
const prefixOf = (entry: string): string | undefined => (entry.endsWith("*") ? entry.slice(0, -1) : undefined)

/** The entries admitted by BOTH allowlists. An empty result admits nothing. */
function intersectAllow(a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  for (const x of a) {
    for (const y of b) {
      const px = prefixOf(x)
      const py = prefixOf(y)
      if (px === undefined && py === undefined) {
        if (x === y) out.add(x)
      } else if (py === undefined) {
        if (y.startsWith(px!)) out.add(y)
      } else if (px === undefined) {
        if (x.startsWith(py)) out.add(x)
      } else if (px.startsWith(py)) out.add(x)
      else if (py.startsWith(px)) out.add(y)
    }
  }
  return out
}

/**
 * The deny and allow lists a gateway applies for a request: the URL's
 * (`url`) narrowed by what was recorded for the resolved caller session
 * (`recorded`). No record returns `url` untouched. An allowlist that nothing
 * survives comes back EMPTY, which means "admit nothing" (see `toolListsAdmit`).
 */
export function effectiveToolLists(
  url: ToolLists,
  recorded: SessionToolRestrictions | undefined,
  /** `profile: false` leaves the recorded profile out: it shortens a harness's tool list, it is not a permission. */
  only?: { profile?: boolean },
): ToolLists {
  if (!recorded) return url
  const deny = new Set([...(url.denyTools ?? []), ...(recorded.denyTools ?? [])])
  let allow = url.allowTools
  const narrow = (set: ReadonlySet<string> | undefined): void => {
    if (set) allow = allow ? intersectAllow(allow, set) : set
  }
  narrow(recorded.allowTools?.length ? new Set(recorded.allowTools) : undefined)
  if (only?.profile !== false) narrow(resolveToolProfileAllowSet(parseToolProfileList(recorded.profile)))
  return { denyTools: deny.size > 0 ? deny : undefined, allowTools: allow }
}
