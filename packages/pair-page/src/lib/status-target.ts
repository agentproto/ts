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

/**
 * Pick the target to open once the tunnel is open. A requested app (path or
 * validated `next=`) always wins, with its query/session intact; the stored
 * path is only a fallback when no app was requested. The slot is cleared in
 * both cases so no path is left behind.
 */
export function chooseOpenTarget(
  id: string,
  requestedDeep: boolean,
  nextUrl: string,
  storage: ResumeStorage | undefined,
  now: number = Date.now(),
): string {
  let target = nextUrl
  if (!requestedDeep) {
    const stored = consumeResume(storage, id, now)
    if (stored) target = stored
  }
  clearResume(storage)
  return target
}

/**
 * Remember the requested app only once the missing credential is confirmed
 * (not on the URL hint alone).
 */
export function rememberMissingTarget(
  id: string,
  plan: Pick<StatusTargets, "requestedDeep" | "resumePath">,
  missingConfirmed: boolean,
  storage: ResumeStorage | undefined,
  now: number = Date.now(),
): boolean {
  if (!missingConfirmed || !plan.requestedDeep || !plan.resumePath || !isPairingId(id)) return false
  return rememberResume(storage, id, plan.resumePath, now)
}

/**
 * After a pairing is confirmed, always go through the status page: it shows
 * the storage warning first when the browser may erase the pairing, then
 * opens the remembered app (if any). The slot is left untouched for it.
 */
export function pairingCompletePath(id: string, _storage?: ResumeStorage, _now: number = Date.now()): string {
  return statusPath(id)
}

/** A failed or declined pairing must not leave a remembered app path behind. */
export function pairingFailed(storage: ResumeStorage | undefined): void {
  clearResume(storage)
}
