/**
 * Merging two levels of a data requirement.
 *
 * A policy arrives in layers — a key, a route, the call itself — and each layer
 * may name a requirement. The effective one is their merge, and it follows from
 * one sentence: the finer level may HARDEN the coarser one, never loosen it.
 * Every field is a way of getting that wrong:
 *
 *   - `maxRetentionDays` takes the shorter of the two, zero counting as a
 *     duration rather than as "unset";
 *   - `training` is `deny` as soon as one level says so, since it has no other
 *     value;
 *   - `regions` INTERSECTS. A level permitting the European Union and a level
 *     permitting Europe plus the United States leave Europe, because the list is
 *     judged by inclusion: every region a host publishes must be inside it;
 *   - `zdr` is demanded as soon as one level demands it.
 *
 * Two levels that share nothing on a field are a CONTRADICTION, not a missing
 * value. Two disjoint region lists merge to an EMPTY list, which no host can
 * satisfy, and never to `undefined`, which every host satisfies. The empty list
 * survives the merge on purpose: dropping it would read as "no list", and a
 * contradiction between two fixed levels must refuse rather than widen.
 *
 * The result is a new object when both levels exist; a single level is returned
 * untouched, being immutable by contract. `undefined` means the merged policy
 * demands nothing at all.
 */

import type { DataRequirement } from "./requirements.js"
import type { RegionCode } from "./schema.js"

/** The requirement both levels name, hardened field by field. */
export function mergeDataRequirement(
  finer: DataRequirement | undefined,
  coarser: DataRequirement | undefined,
): DataRequirement | undefined {
  if (finer === undefined) return coarser
  if (coarser === undefined) return finer

  const merged: DataRequirement = {}

  const retention = shorter(finer.maxRetentionDays, coarser.maxRetentionDays)
  if (retention !== undefined) merged.maxRetentionDays = retention

  if (finer.training === "deny" || coarser.training === "deny") merged.training = "deny"

  const regions = intersectRegions(finer.regions, coarser.regions)
  if (regions !== undefined) merged.regions = regions

  if (finer.zdr === true || coarser.zdr === true) merged.zdr = true

  return Object.keys(merged).length > 0 ? merged : undefined
}

/** The shorter of two durations; `0` is a duration, not an absent value. */
function shorter(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.min(a, b)
}

/**
 * The codes both lists name, in the order they were first written. A code that
 * only one side names is dropped: it is permitted by one level and not by the
 * other, and the request must satisfy both.
 */
function intersectRegions(
  finer: readonly RegionCode[] | undefined,
  coarser: readonly RegionCode[] | undefined,
): readonly RegionCode[] | undefined {
  if (finer === undefined) return coarser === undefined ? undefined : [...coarser]
  if (coarser === undefined) return [...finer]

  const coarse = new Set(coarser)
  const fine = new Set(finer)
  const shared: RegionCode[] = []
  for (const code of finer) if (coarse.has(code)) shared.push(code)
  for (const code of coarser) if (fine.has(code) && !shared.includes(code)) shared.push(code)
  return shared
}
