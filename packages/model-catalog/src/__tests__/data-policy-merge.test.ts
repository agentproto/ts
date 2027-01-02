/**
 * Merging two levels of a data requirement, and the cases where the level a
 * requirement came from is what decides a call.
 *
 * A policy arrives in layers: a key, a route, a call. Each layer may name a
 * requirement, and the effective one is their merge — the finer level may
 * harden what a coarser one asks, never loosen it. Getting that wrong is quiet:
 * a permissive call that overwrites a strict key sends data nobody allowed to
 * leave, and no error is raised anywhere.
 *
 * Two kinds of case below:
 *
 *   - the field table, one row per pair the routing specification names, with
 *     the result a host has to be able to reproduce without changing behaviour;
 *   - six of the ten routing cases, judged through a merge rather than through
 *     one requirement, so the multi-level path is exercised end to end.
 *
 * Pure data, pure functions, and a `today` always passed in.
 */

import { describe, expect, it } from "vitest"
import {
  ZDR_MAX_AGE_DAYS,
  assertDataRequirement,
  evaluateHosts,
  mergeDataRequirement,
  satisfiesRequirement,
  type DataRequirement,
  type HostFacts,
  type RegionCode,
  type ZdrLayer,
} from "../data-policy/index.js"

const MODEL = "acme/model-x"
const SOURCE = { url: "https://example.com/policy", readAt: "2027-01-01" }

/** Facts with nothing known, to be overridden per case. */
function facts(overrides: Partial<HostFacts> = {}): HostFacts {
  return {
    operator: "acme",
    retention: { kind: "unknown", source: null },
    training: { kind: "unknown", source: null },
    regions: { source: null },
    ...overrides,
  }
}

const LAYER: ZdrLayer = {
  sourceUrl: "https://example.com/zdr",
  fetchedAt: "2027-01-01",
  hosts: { "acme-host": "Acme", "acme-unsafe": "Acme" },
  models: {
    [MODEL]: { "acme-host": false, "acme-unsafe": true },
  },
}

/** A day inside the layer's window, and the first one past it. */
const FRESH_DAY = "2027-01-02"
const STALE_DAY = new Date(
  Date.parse(`${LAYER.fetchedAt}T00:00:00Z`) + (ZDR_MAX_AGE_DAYS + 1) * 86_400_000,
)
  .toISOString()
  .slice(0, 10)

describe("a merge hardens, never loosens", () => {
  const retention: DataRequirement = { maxRetentionDays: 30 }
  const training: DataRequirement = { training: "deny" }

  it("keeps the other level when one of them is absent", () => {
    expect(mergeDataRequirement(undefined, undefined)).toBeUndefined()
    // A copy, not the caller's object: a normalized list must not be shared with
    // a level someone else still holds.
    expect(mergeDataRequirement(retention, undefined)).toEqual(retention)
    expect(mergeDataRequirement(undefined, retention)).toEqual(retention)
  })

  it("reports a merge of two levels that demand nothing as demanding nothing", () => {
    expect(mergeDataRequirement({}, {})).toBeUndefined()
  })

  it("takes the shorter retention, zero included", () => {
    expect(mergeDataRequirement({ maxRetentionDays: 7 }, { maxRetentionDays: 30 })).toEqual({
      maxRetentionDays: 7,
    })
    expect(mergeDataRequirement({ maxRetentionDays: 0 }, { maxRetentionDays: 30 })).toEqual({
      maxRetentionDays: 0,
    })
  })

  it("keeps `training: deny` when either level asks for it", () => {
    expect(mergeDataRequirement(training, {})).toEqual({ training: "deny" })
    expect(mergeDataRequirement({}, training)).toEqual({ training: "deny" })
  })

  it("intersects the permitted geography: both levels must hold", () => {
    expect(mergeDataRequirement({ regions: ["eu"] }, { regions: ["eu", "us"] })).toEqual({
      regions: ["eu"],
    })
    expect(mergeDataRequirement({ regions: ["eu", "us"] }, { regions: ["us", "ch"] })).toEqual({
      regions: ["us"],
    })
  })

  it("keeps disjoint regions as an empty list, which refuses every host", () => {
    // Dropping the list would read as "no list", which admits everyone: a
    // contradiction between two fixed levels must refuse, not widen.
    expect(mergeDataRequirement({ regions: ["eu"] }, { regions: ["us"] })).toEqual({ regions: [] })
  })

  it("copies the list of the level that names one, rather than sharing it", () => {
    const only: readonly RegionCode[] = ["eu"]
    const merged = mergeDataRequirement({ regions: only }, {})
    expect(merged?.regions).toEqual(["eu"])
    expect(merged?.regions).not.toBe(only)
  })

  it("demands a zero-retention endpoint when either level asks", () => {
    expect(mergeDataRequirement({ zdr: true }, {})).toEqual({ zdr: true })
    expect(mergeDataRequirement({ zdr: true }, { zdr: false })).toEqual({ zdr: true })
  })

  it("merges three levels to the same requirement in either order", () => {
    const call: DataRequirement = { maxRetentionDays: 30, regions: ["eu", "us"] }
    const route: DataRequirement = { maxRetentionDays: 7, training: "deny" }
    const key: DataRequirement = { regions: ["eu"], zdr: true }

    const leftFirst = mergeDataRequirement(mergeDataRequirement(key, route), call)
    const rightFirst = mergeDataRequirement(key, mergeDataRequirement(route, call))

    expect(leftFirst).toEqual({ maxRetentionDays: 7, training: "deny", regions: ["eu"], zdr: true })
    expect(rightFirst).toEqual(leftFirst)
  })
})

describe("a level is normalised and checked before it is merged", () => {
  /** A level as it arrives from JSON: the closed type cannot be trusted. */
  const fromJson = (requirement: Record<string, unknown>): DataRequirement =>
    requirement as unknown as DataRequirement

  it("reads a region code whatever its case, and returns the canonical spelling", () => {
    // `EU` and `eu` are one region. Comparing the spelling would leave the
    // request with an empty permitted list, so every host would be refused for
    // a difference that does not exist.
    expect(
      mergeDataRequirement(fromJson({ regions: ["EU"] }), { regions: ["eu"] }),
    ).toEqual({ regions: ["eu"] })
    expect(
      mergeDataRequirement(fromJson({ regions: ["EU", "Us"] }), { regions: ["eu"] }),
    ).toEqual({ regions: ["eu"] })
    expect(mergeDataRequirement(fromJson({ regions: ["EU"] }), {})).toEqual({ regions: ["eu"] })
  })

  it("refuses a retention that is not a non-negative integer", () => {
    expect(() => mergeDataRequirement({ maxRetentionDays: Number.NaN }, { maxRetentionDays: 7 })).toThrow(
      /maxRetentionDays/,
    )
    expect(() => mergeDataRequirement({ maxRetentionDays: -1 }, {})).toThrow(/maxRetentionDays/)
    expect(() => mergeDataRequirement({}, { maxRetentionDays: 7.5 })).toThrow(/maxRetentionDays/)
    expect(() =>
      mergeDataRequirement({ maxRetentionDays: Number.NaN }, undefined),
    ).toThrow(/maxRetentionDays/)
  })

  it("refuses a region code outside the closed vocabulary", () => {
    expect(() => mergeDataRequirement({ regions: ["europe" as RegionCode] }, {})).toThrow(/regions/)
  })

  it("refuses a field it does not know, instead of dropping it quietly", () => {
    const typo = { maxRetentionDay: 7 } as unknown as DataRequirement
    expect(() => mergeDataRequirement(typo, {})).toThrow(/maxRetentionDay/)
    expect(() => mergeDataRequirement({}, typo)).toThrow(/maxRetentionDay/)
  })

  it("refuses a malformed region list as a problem, never a TypeError", () => {
    // Boundary input: these shapes arrive from JSON, not from a typed caller.
    const shapes: unknown[] = [null, {}, 42, "eu", ["eu", 42], [null], [[]]]
    for (const regions of shapes) {
      expect(() => mergeDataRequirement({ regions } as unknown as DataRequirement, {})).toThrow(
        /invalid finer data requirement: .*regions/,
      )
    }
  })

  it("refuses a level that is not an object, an array included", () => {
    // `typeof [] === "object"` and `Object.keys([])` is empty, so an array would
    // otherwise read as a requirement that demands nothing.
    expect(() => mergeDataRequirement(null as unknown as DataRequirement, {})).toThrow(
      /invalid finer data requirement/,
    )
    expect(() => mergeDataRequirement([] as unknown as DataRequirement, { zdr: true })).toThrow(
      /invalid finer data requirement/,
    )
    expect(() => assertDataRequirement([] as unknown as DataRequirement)).toThrow(
      /a data requirement is an object/,
    )
  })
})

describe("a region code written in another case is one region everywhere", () => {
  const inEu = facts({ regions: { inference: ["eu"], storage: ["eu"], source: SOURCE } })
  const mixedCase = { regions: ["EU"] } as unknown as DataRequirement

  it("satisfiesRequirement admits an `eu` host against a requirement spelled `EU`", () => {
    expect(satisfiesRequirement(inEu, mixedCase)).toEqual({ ok: true, unmet: [] })
  })

  it("still refuses a `us` host against a requirement spelled `EU`", () => {
    const inUs = facts({ regions: { inference: ["us"], storage: ["us"], source: SOURCE } })
    expect(satisfiesRequirement(inUs, mixedCase).unmet).toEqual(["region_not_permitted"])
  })

  it("evaluateHosts accepts a mixed-case list and judges with it, without throwing", () => {
    const evaluation = evaluateHosts({
      model: MODEL,
      hosts: [{ operator: "acme-host", tag: "acme-host" }],
      requirement: mixedCase,
      zdr: LAYER,
      today: FRESH_DAY,
    })
    // The geography of this host is unpublished, which is what a region
    // requirement must report — and not a refusal for a spelling mismatch.
    expect(evaluation.refusedByReason).toEqual({ region_unknown: 1 })
  })
})

describe("the merge table a host can reproduce", () => {
  const rows: Array<{
    label: string
    finer?: DataRequirement
    coarser?: DataRequirement
    merged?: DataRequirement
  }> = [
    { label: "nothing either side", merged: undefined },
    { label: "retention only, finer", finer: { maxRetentionDays: 7 }, merged: { maxRetentionDays: 7 } },
    { label: "training only, coarser", coarser: { training: "deny" }, merged: { training: "deny" } },
    {
      label: "two retentions",
      finer: { maxRetentionDays: 7 },
      coarser: { maxRetentionDays: 30 },
      merged: { maxRetentionDays: 7 },
    },
    {
      label: "zero beats a longer cap",
      finer: { maxRetentionDays: 0 },
      coarser: { maxRetentionDays: 30 },
      merged: { maxRetentionDays: 0 },
    },
    {
      label: "training kept against an empty level",
      finer: { training: "deny" },
      coarser: {},
      merged: { training: "deny" },
    },
    { label: "two empty levels", finer: {}, coarser: {}, merged: undefined },
    {
      label: "region inside a wider one",
      finer: { regions: ["eu"] },
      coarser: { regions: ["eu", "us"] },
      merged: { regions: ["eu"] },
    },
    {
      label: "shared region",
      finer: { regions: ["eu", "us"] },
      coarser: { regions: ["us", "ch"] },
      merged: { regions: ["us"] },
    },
    {
      label: "disjoint regions",
      finer: { regions: ["eu"] },
      coarser: { regions: ["us"] },
      merged: { regions: [] },
    },
    {
      label: "every field at once",
      finer: { maxRetentionDays: 7, training: "deny", regions: ["eu"] },
      coarser: { maxRetentionDays: 14, regions: ["eu", "us"] },
      merged: { maxRetentionDays: 7, training: "deny", regions: ["eu"] },
    },
  ]

  for (const row of rows) {
    it(row.label, () => {
      expect(mergeDataRequirement(row.finer, row.coarser)).toEqual(row.merged)
    })
  }
})

describe("the routing cases, judged through a merge", () => {
  it("1. nothing demanded, unknown retention: served, and the unknown stays visible", () => {
    const merged = mergeDataRequirement({}, {})
    expect(merged).toBeUndefined()

    const verdict = satisfiesRequirement(facts(), merged ?? {})
    expect(verdict.ok).toBe(true)
    expect(verdict.unmet).toEqual([])
  })

  it("3. a cap of zero, a host absent from the zero-retention list: refused as unknown", () => {
    const merged = mergeDataRequirement({ maxRetentionDays: 30 }, { maxRetentionDays: 0 })
    const evaluation = evaluateHosts({
      model: MODEL,
      hosts: [{ operator: "baidu", tag: "baidu" }],
      requirement: merged,
      zdr: LAYER,
      today: FRESH_DAY,
    })

    expect(evaluation.admitted).toEqual([])
    expect(evaluation.refusedByReason).toEqual({ retention_unknown: 1 })
  })

  it("4. a listed host that may copy safety traffic: refused, though a zero-retention flag alone would take it", () => {
    const merged = mergeDataRequirement({ maxRetentionDays: 0 }, { zdr: true })
    const evaluation = evaluateHosts({
      model: MODEL,
      hosts: [{ operator: "acme-unsafe", tag: "acme-unsafe" }],
      requirement: merged,
      zdr: LAYER,
      today: FRESH_DAY,
    })

    expect(evaluation.admitted).toEqual([])
    // Listed, so a zero-retention flag on its own would take it. The extra copy
    // it may keep is what refuses it — and its retention is unknown besides,
    // since a safety-retention row is not a promise that nothing is kept.
    expect(evaluation.refusedByReason).toEqual({
      zdr_safety_retention: 1,
      retention_unknown: 1,
    })
  })

  it("7. a region requirement from the key, a wider one from the call: the key wins", () => {
    const merged = mergeDataRequirement({ regions: ["eu"] }, { regions: ["eu", "us"] })
    expect(merged).toEqual({ regions: ["eu"] })

    const verdict = satisfiesRequirement(
      facts({
        regions: { inference: ["eu", "us"], storage: ["eu"], source: SOURCE },
      }),
      merged ?? {},
    )

    expect(verdict.ok).toBe(false)
    expect(verdict.unmet).toEqual(["region_not_permitted"])
  })

  it("7b. two disjoint region lists refuse every host instead of throwing", () => {
    const merged = mergeDataRequirement({ regions: ["eu"] }, { regions: ["us"] })
    const evaluation = evaluateHosts({
      model: MODEL,
      hosts: [{ operator: "acme-host", tag: "acme-host" }],
      requirement: merged,
      zdr: LAYER,
      today: FRESH_DAY,
    })

    expect(evaluation.admitted).toEqual([])
    expect(evaluation.refusedByReason).toEqual({ region_not_permitted: 1 })
  })

  it("9. a rung whose host cannot prove it is skipped; the next one serves", () => {
    const merged = mergeDataRequirement({ training: "deny" }, {})
    const unknownRung = evaluateHosts({
      model: MODEL,
      hosts: [{ operator: "acme", tag: "acme" }],
      requirement: merged,
      zdr: LAYER,
      today: FRESH_DAY,
    })
    const provenRung = satisfiesRequirement(
      facts({ training: { kind: "no", source: SOURCE } }),
      merged ?? {},
    )

    expect(unknownRung.admitted).toEqual([])
    expect(unknownRung.refusedByReason).toEqual({ training_unknown: 1 })
    expect(provenRung).toEqual({ ok: true, unmet: [] })
  })

  it("10. the sheet expires between two attempts: the second target is refused", () => {
    const merged = mergeDataRequirement({ maxRetentionDays: 0, zdr: true }, {})
    const target = [{ operator: "acme-host", tag: "acme-host" }]

    const first = evaluateHosts({
      model: MODEL,
      hosts: target,
      requirement: merged,
      zdr: LAYER,
      today: FRESH_DAY,
    })
    const second = evaluateHosts({
      model: MODEL,
      hosts: target,
      requirement: merged,
      zdr: LAYER,
      today: STALE_DAY,
    })

    expect(first.admitted).toEqual(["acme-host"])
    expect(second.admitted).toEqual([])
    expect(second.refusedByReason).toEqual({ zdr_not_listed: 1, retention_unknown: 1 })
  })
})
