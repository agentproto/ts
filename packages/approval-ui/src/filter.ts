/**
 * The list filters: origin first, then category. A request whose origin is not
 * verified (or absent) is never hidden by any filter: the reader must always be
 * able to see a request nobody could vouch for.
 */

import type { ApprovalFilter, ApprovalItem } from "./types.js"

/** True when the daemon vouched for the origin of this request. */
export const hasVerifiedOrigin = (item: ApprovalItem): boolean => item.source?.verified === true

/** The origin filter value that lists only the requests without a verified origin. */
export const ORIGIN_UNVERIFIED = "::unverified"

/** The option value of an origin: `type:id`. */
export const originKey = (source: { type: string; id: string }): string => `${source.type}:${source.id}`

export function matchesFilter(item: ApprovalItem, filter: ApprovalFilter): boolean {
  const category = filter.category !== undefined && filter.category !== "" ? filter.category : undefined
  if (filter.origin === ORIGIN_UNVERIFIED) {
    // Asked for by name: only the requests nobody vouched for, narrowed by type when one is chosen.
    return !hasVerifiedOrigin(item) && (category === undefined || item.category === category)
  }
  // Any other filter: a request without a verified origin is never hidden.
  if (!hasVerifiedOrigin(item)) return true
  const s = item.source!
  if (filter.origin !== undefined && filter.origin !== "") {
    const wantsId = filter.origin.includes(":")
    if (wantsId ? originKey(s) !== filter.origin : s.type !== filter.origin) return false
  }
  if (filter.category !== undefined && filter.category !== "" && item.category !== filter.category) return false
  return true
}

export function filterApprovals(items: readonly ApprovalItem[], filter: ApprovalFilter): ApprovalItem[] {
  return items.filter(item => matchesFilter(item, filter))
}

/** Distinct values to offer, in first-seen order. Verified origins only; every category seen, unknown ones included. */
export function filterOptions(items: readonly ApprovalItem[]): { origins: string[]; categories: string[] } {
  const origins: string[] = []
  const categories: string[] = []
  for (const item of items) {
    if (hasVerifiedOrigin(item)) {
      const key = originKey(item.source!)
      if (!origins.includes(key)) origins.push(key)
    }
    if (item.category !== undefined && item.category !== "" && !categories.includes(item.category)) categories.push(item.category)
  }
  return { origins, categories }
}
