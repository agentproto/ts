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
 * Neither level is taken on trust. Each is checked before anything is merged —
 * a retention that is not a non-negative integer, a region code outside the
 * vocabulary, a field this module does not know — because the alternative is a
 * result that looks like a requirement and admits a host nobody allowed. Types
 * do not survive the boundary either: these values arrive from JSON and from
 * callers in other languages.
 *
 * Region codes leave in the registry's spelling whatever case they were written
 * in, and every result is a fresh object, so no caller holds a shared reference
 * to a normalized list.
 */

import {
  canonicalRegionCodes,
  validateDataRequirement,
  type DataRequirement,
} from "./requirements.js"
import type { RegionCode } from "./schema.js"

/** The requirement both levels name, hardened field by field. */
export function mergeDataRequirement(
  finer: DataRequirement | undefined,
  coarser: DataRequirement | undefined,
): DataRequirement | undefined {
  const fine = checkedLevel(finer, "finer")
  const coarse = checkedLevel(coarser, "coarser")

  const merged: DataRequirement = {}

  const retention = shorter(fine?.maxRetentionDays, coarse?.maxRetentionDays)
  if (retention !== undefined) merged.maxRetentionDays = retention

  if (fine?.training === "deny" || coarse?.training === "deny") merged.training = "deny"

  const regions = intersectRegions(fine?.regions, coarse?.regions)
  if (regions !== undefined) merged.regions = regions

  if (fine?.zdr === true || coarse?.zdr === true) merged.zdr = true

  return Object.keys(merged).length > 0 ? merged : undefined
}

/**
 * A level, once it is known to be one. A merged contradiction carries an empty
 * region list and stays a legal level here: it is what the second merge of a
 * chain has to accept as input.
 */
function checkedLevel(
  level: DataRequirement | undefined,
  which: "finer" | "coarser",
): DataRequirement | undefined {
  if (level === undefined) return undefined
  const problems = validateDataRequirement(level, { allowEmptyRegions: true })
  if (problems.length > 0) {
    throw new Error(`invalid ${which} data requirement: ${problems.join("; ")}`)
  }
  return level
}

/** The shorter of two durations; `0` is a duration, not an absent value. */
function shorter(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.min(a, b)
}

/**
 * The codes both lists name, in the registry's spelling, in the order they were
 * first written. A code that only one side names is dropped: it is permitted by
 * one level and not by the other, and the request must satisfy both.
 */
function intersectRegions(
  finer: readonly RegionCode[] | undefined,
  coarser: readonly RegionCode[] | undefined,
): readonly RegionCode[] | undefined {
  if (finer === undefined) return canonicalRegionCodes(coarser)
  if (coarser === undefined) return canonicalRegionCodes(finer)

  const fine = canonicalRegionCodes(finer) ?? []
  const coarse = canonicalRegionCodes(coarser) ?? []
  const shared: RegionCode[] = []
  for (const code of fine) if (coarse.includes(code) && !shared.includes(code)) shared.push(code)
  for (const code of coarse) if (fine.includes(code) && !shared.includes(code)) shared.push(code)
  return shared
}
