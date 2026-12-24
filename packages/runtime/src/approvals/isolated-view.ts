/**
 * What a request of an app served on its own origin shows to a reader that may not reach the app: the request stays (so an operator still
 * sees that one waits), its content does not. One function decides, for every place a request leaves the daemon.
 *
 * A reader may see the content when it passes the app's own reach rule (`isolatedAppRefusal`), or when it holds the proof that already lets a
 * person decide through `web_click` (a listed origin and the daemon's token): whoever can approve sees what they approve.
 */
import { isIsolatedApp, isolatedAppRefusal } from "../apps/isolated/reach.js"
import type { ApprovalRecord } from "./types.js"
import type { ApprovalListFilter } from "./filter.js"
import { deriveApprovalState } from "./classification.js"

/** The marker a withheld request carries. */
export const APPROVAL_WITHHELD = "app_isolated"

/** The only fields a withheld request keeps (listed again in `withheld`); anything added to a request later is withheld by default. */
export type WithheldApproval = Pick<ApprovalRecord, "id" | "status" | "kind"> & Partial<Pick<ApprovalRecord, "appId" | "category" | "requestedAt" | "expiresAt" | "consumedAt" | "cancelledAt">> & { withheld: typeof APPROVAL_WITHHELD }

/** `mayRead(appId)`: whether this reader sees the content of a request that names that app. */
export type MayRead = (appId: string) => boolean

/** The reach rule alone, for a reader with no HTTP request (the MCP tools). */
export const mayReadByReach: MayRead = appId => isolatedAppRefusal(appId) === undefined

/**
 * Whether this request is named by its id, not its title, in the lists that are written once for every reader (a session's waiting list, the follow-up ledger).
 * The title follows the same rule as the content (`isIsolatedApp`, which counts a panel that must be served on its own origin), not `anyIsolated()`:
 * these lists have no reader to judge, so the title is left out for every app whose content may be withheld from someone.
 */
export const keepsTitleOff = (r: { appId?: string }): boolean => r.appId !== undefined && isIsolatedApp(r.appId)

/** The pending requests as a session's waiting list reads them: a request of an isolated app is listed with no title (the list names it `Approval <id>`). */
export const heldApprovalSources = <R extends { appId?: string; title: string }>(list: () => R[]): (() => R[]) =>
  () => list().map(r => (keepsTitleOff(r) ? { ...r, title: "" } : r))

export const isWithheldFor = (r: { appId?: string }, may: MayRead): boolean => r.appId !== undefined && !may(r.appId)

export function withheld(r: ApprovalRecord): WithheldApproval {
  return {
    id: r.id, status: r.status, kind: r.kind,
    ...(r.appId !== undefined ? { appId: r.appId } : {}),
    ...(r.category !== undefined ? { category: r.category } : {}),
    ...(r.requestedAt !== undefined ? { requestedAt: r.requestedAt } : {}),
    ...(r.expiresAt !== undefined ? { expiresAt: r.expiresAt } : {}),
    ...(r.consumedAt !== undefined ? { consumedAt: r.consumedAt } : {}),
    ...(r.cancelledAt !== undefined ? { cancelledAt: r.cancelledAt } : {}),
    withheld: APPROVAL_WITHHELD,
  }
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
  // A withheld request answers a `state` filter on the state its kept fields give, never on the fields that are left out.
  const keptState = (r: ApprovalRecord) => deriveApprovalState({ status: r.status, ...(r.consumedAt !== undefined ? { consumedAt: r.consumedAt } : {}) })
  const matches = (r: ApprovalRecord): boolean => (isWithheldFor(r, may) ? filter?.state === undefined || keptState(r) === filter.state : ids.has(r.id))
  return wide.filter(matches).map(r => seenBy(r, may))
}
