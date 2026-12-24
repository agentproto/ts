/**
 * What a request of an app served on its own origin shows to a reader that may not reach the app: the request stays (so an operator still
 * sees that one waits), its content does not. One function decides, for every place a request leaves the daemon.
 *
 * A reader may see the content when it passes the app's own reach rule (`isolatedAppRefusal`), or when it holds the proof that already lets a
 * person decide through `web_click` (a listed origin and the daemon's token): whoever can approve sees what they approve.
 */
import { isolatedAppRefusal } from "../apps/isolated/reach.js"
import type { ApprovalRecord } from "./types.js"
import type { ApprovalListFilter } from "./filter.js"

/** The marker a withheld request carries. */
export const APPROVAL_WITHHELD = "app_isolated"

/** The only fields a withheld request keeps; anything added to a request later is withheld by default. */
const KEPT = ["id", "appId", "status", "kind", "category", "requestedAt", "expiresAt", "consumedAt", "cancelledAt"] as const

export type WithheldApproval = Pick<ApprovalRecord, "id" | "status" | "kind"> & Partial<Pick<ApprovalRecord, "appId" | "category" | "requestedAt" | "expiresAt" | "consumedAt" | "cancelledAt">> & { withheld: typeof APPROVAL_WITHHELD }

/** `mayRead(appId)`: whether this reader sees the content of a request that names that app. */
export type MayRead = (appId: string) => boolean

/** The reach rule alone, for a reader with no HTTP request (the MCP tools). */
export const mayReadByReach: MayRead = appId => isolatedAppRefusal(appId) === undefined

export const isWithheldFor = (r: { appId?: string }, may: MayRead): boolean => r.appId !== undefined && !may(r.appId)

export function withheld(r: ApprovalRecord): WithheldApproval {
  const out: Record<string, unknown> = {}
  for (const k of KEPT) if (r[k] !== undefined) out[k] = r[k]
  out.withheld = APPROVAL_WITHHELD
  return out as unknown as WithheldApproval
}

/** The record as this reader sees it. */
export const seenBy = <R extends ApprovalRecord>(r: R, may: MayRead): R | WithheldApproval => (isWithheldFor(r, may) ? withheld(r) : r)

/** The filter parts that only look at fields a withheld request keeps. */
const safeFilter = (f: ApprovalListFilter | undefined): ApprovalListFilter | undefined => {
  if (f === undefined) return undefined
  const out: ApprovalListFilter = {}
  if (f.status !== undefined) out.status = f.status
  if (f.category !== undefined) out.category = f.category
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * The list as this reader sees it. A withheld request is matched on what it keeps only, so a filter on a withheld field cannot tell
 * whether it matches: every other filter part narrows the readable requests alone.
 */
export function listSeenBy(list: (f?: ApprovalListFilter) => ApprovalRecord[], filter: ApprovalListFilter | undefined, may: MayRead): Array<ApprovalRecord | WithheldApproval> {
  const full = list(filter)
  const wide = list(safeFilter(filter))
  if (!wide.some(r => isWithheldFor(r, may))) return full
  const ids = new Set(full.map(r => r.id))
  return wide.filter(r => isWithheldFor(r, may) || ids.has(r.id)).map(r => seenBy(r, may))
}
