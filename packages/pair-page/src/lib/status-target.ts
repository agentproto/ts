/**
 * Where the status page should send the browser once the pairing is open,
 * and what deep target it should remember while it is not paired. Kept free
 * of DOM-only imports so the worker-redirect (`?state=not_paired&next=…`)
 * and direct deep-link cases are unit-testable under node.
 */

import { controlCenterUrl, isPairingId } from "./pair"
import { safePairingPath, validResumePath } from "./resume"

/** Only ever send the user back inside this pairing's own scope. */
export function resolveNext(
  id: string,
  fromQuery: string | null,
  here: string | null,
  origin?: string,
): string {
  for (const candidate of [fromQuery, here]) {
    if (candidate && safePairingPath(id, candidate, origin) !== null) return candidate
  }
  return controlCenterUrl(id)
}

export interface StatusTargets {
  /** Where to hand off once the tunnel is open. */
  next: string
  /** A specific app was requested: a direct deep path or a validated `next=`. */
  requestedDeep: boolean
  /** Path to remember for resume (pathname only), or null. */
  resumePath: string | null
}

export function planStatusTargets(
  id: string,
  input: { pathname: string; search: string; deep: boolean; origin?: string },
): StatusTargets {
  const params = new URLSearchParams(input.search)
  const here = input.deep ? input.pathname + input.search : null
  const next = resolveNext(id, params.get("next"), here, input.origin)
  const requestedDeep = input.deep || next !== controlCenterUrl(id)
  let resumePath: string | null = null
  if (requestedDeep && isPairingId(id)) {
    const origin = input.origin ?? "https://pair.invalid"
    try {
      const pathname = new URL(next, origin).pathname
      if (validResumePath(id, pathname, origin)) resumePath = pathname
    } catch {
      // Not a usable URL: nothing to remember.
    }
  }
  return { next, requestedDeep, resumePath }
}
