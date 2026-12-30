/**
 * Where the status page should send the browser once the pairing is open,
 * and what deep target it should remember while it is not paired. Kept free
 * of DOM-only imports so the worker-redirect (`?state=not_paired&next=…`)
 * and direct deep-link cases are unit-testable under node.
 */

import { controlCenterUrl, isPairingId, statusPath } from "./pair"
import {
  clearResume,
  consumeResume,
  rememberResume,
  safePairingPath,
  validResumePath,
  type ResumeStorage,
} from "./resume"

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
  /** The accepted target is a specific app (not the Control Center). */
  requestedDeep: boolean
  /** A target was explicitly requested by the page (direct path or valid `next=`),
   *  even when that target is the Control Center itself. */
  explicitTarget: boolean
  /** Path to remember for resume (pathname only), or null. */
  resumePath: string | null
}

export function planStatusTargets(
  id: string,
  input: { pathname: string; search: string; deep: boolean; origin?: string },
): StatusTargets {
  const params = new URLSearchParams(input.search)
  const fromQuery = params.get("next")
  const here = input.deep ? input.pathname + input.search : null
  const queryValid = fromQuery !== null && safePairingPath(id, fromQuery, input.origin) !== null
  const hereValid = here !== null && safePairingPath(id, here, input.origin) !== null
  const next = resolveNext(id, fromQuery, here, input.origin)
  const requestedDeep = next !== controlCenterUrl(id)
  const explicitTarget = queryValid || hereValid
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
  return { next, requestedDeep, explicitTarget, resumePath }
}

/**
 * Pick the target to open once the tunnel is open. A requested app (path or
 * validated `next=`) always wins, with its query/session intact, and an
 * explicit `next=` for the Control Center opens the Control Center instead of
 * an older remembered app. The stored path is only a fallback when no target
 * was requested. The slot for this daemon is cleared in every case.
 */
export function chooseOpenTarget(
  id: string,
  plan: Pick<StatusTargets, "requestedDeep" | "explicitTarget">,
  nextUrl: string,
  storage: ResumeStorage | undefined,
  now: number = Date.now(),
): string {
  let target = nextUrl
  if (!plan.explicitTarget && !plan.requestedDeep) {
    const stored = consumeResume(storage, id, now)
    if (stored) target = stored
  }
  clearResume(storage, id)
  return target
}

/**
 * Remember the requested app only once the missing credential is confirmed
 * (not on the URL hint alone).
 */
export function rememberMissingTarget(
  id: string,
  plan: Pick<StatusTargets, "requestedDeep" | "explicitTarget" | "resumePath">,
  missingConfirmed: boolean,
  storage: ResumeStorage | undefined,
  now: number = Date.now(),
): boolean {
  if (!missingConfirmed || !isPairingId(id)) return false
  if (plan.requestedDeep && plan.resumePath) return rememberResume(storage, id, plan.resumePath, now)
  // An explicit Control Center target must not fall back to an older remembered app.
  if (plan.explicitTarget) clearResume(storage, id)
  return false
}

/**
 * After a pairing is confirmed, always go through the status page: it shows
 * the storage warning first when the browser may erase the pairing, then
 * opens the remembered app (if any). The slot is left untouched for it.
 */
export function pairingCompletePath(id: string, _storage?: ResumeStorage, _now: number = Date.now()): string {
  return statusPath(id)
}

/** A failed or declined pairing for `id` must not leave its remembered app
 *  path behind (another daemon's slot is left alone). */
export function pairingFailed(storage: ResumeStorage | undefined, id: string): void {
  clearResume(storage, id)
}
