import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  DEFAULT_MAX_AGE_DAYS,
  daysBetweenIso,
  endpointDrifts,
  endpointPanelAge,
  type EndpointRate,
} from "../endpoint-audit.js"
import { endpointAuditBreached, runEndpointAudit } from "../endpoint-audit-run.js"

/** packages/catalog-sync/src/__tests__/ → packages/catalog-sync/ */
function catalogSyncDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..")
}

const host = (tag: string, inputPer1M: number, outputPer1M: number): EndpointRate => ({
  tag,
  inputPer1M,
  outputPer1M,
})

describe("endpointDrifts — a host price that moved past the thresholds", () => {
  it("says nothing when the panel did not move", () => {
    const panel = [host("deepinfra/fp4", 0.3, 1.2), host("fireworks", 0.35, 1.4)]
    expect(endpointDrifts(panel, panel)).toEqual([])
  })

  it("flags a doubling even when the absolute price is tiny", () => {
    // The factor rule exists for exactly this: +300 % on a $0.002 rate is
    // still cheap, and still the wrong number to publish.
    const drifts = endpointDrifts([host("wafer", 0.002, 0.002)], [host("wafer", 0.008, 0.002)])
    expect(drifts).toHaveLength(1)
    expect(drifts[0]).toMatchObject({
      tag: "wafer",
      field: "inputPer1M",
      before: 0.002,
      after: 0.008,
      ratio: 4,
      appeared: false,
    })
  })

  it("flags a fifth-of-its-price move that stays under the factor", () => {
    const drifts = endpointDrifts([host("together", 1.5, 6)], [host("together", 1.9, 6)])
    expect(drifts).toHaveLength(1)
    expect(drifts[0]?.percentChange).toBeCloseTo(26.67, 1)
  })

  it("stays quiet inside both thresholds", () => {
    expect(endpointDrifts([host("morph", 1, 2)], [host("morph", 1.1, 2)])).toEqual([])
    // Half the price is a 2x factor and is NOT inside the thresholds: a drop
    // still means the published number is wrong.
    expect(endpointDrifts([host("morph", 1, 2)], [host("morph", 0.5, 2)])).toHaveLength(1)
  })

  it("reports a host that published no price and bills one now", () => {
    const drifts = endpointDrifts([host("new-host", 0, 0)], [host("new-host", 0.4, 1.1)])
    expect(drifts.map(d => d.field).sort()).toEqual(["inputPer1M", "outputPer1M"])
    expect(drifts.every(d => d.appeared && d.ratio === null)).toBe(true)
  })

  it("ignores a host that only appears or only leaves the panel", () => {
    const drifts = endpointDrifts([host("gone", 1, 2)], [host("arrived", 1, 2)])
    expect(drifts).toEqual([])
  })

  it("honours caller thresholds", () => {
    const before = [host("morph", 1, 2)]
    const after = [host("morph", 1.1, 2)]
    expect(endpointDrifts(before, after, { percentChange: 5 })).toHaveLength(1)
    expect(endpointDrifts(before, after, { percentChange: 5, ratioFactor: 20 })).toHaveLength(1)
  })
})

describe("endpointPanelAge — the date the panel last changed", () => {
  const today = "2027-01-01"

  it("counts days since that date", () => {
    expect(daysBetweenIso("2026-12-25", today)).toBe(7)
  })

  it("keeps a recent panel fresh and ages out an old one", () => {
    expect(endpointPanelAge("2026-12-30", today)).toEqual({ state: "fresh", ageDays: 2 })
    expect(endpointPanelAge("2026-11-01", today)).toEqual({
      state: "stale",
      ageDays: 61,
    })
    expect(endpointPanelAge("2026-11-01", today, 90).state).toBe("fresh")
  })

  it("calls a missing or unreadable date unknown, never fresh", () => {
    expect(endpointPanelAge(undefined, today)).toEqual({ state: "unknown", ageDays: null })
    expect(endpointPanelAge(null, today)).toEqual({ state: "unknown", ageDays: null })
    expect(endpointPanelAge("last tuesday", today)).toEqual({ state: "unknown", ageDays: null })
  })

  it("carries a default age limit", () => {
    expect(DEFAULT_MAX_AGE_DAYS).toBe(30)
  })
})

describe("runEndpointAudit — the committed panel against a live one", () => {
  it("reports no drift when the live panel matches what was published", async () => {
    // Echo the committed rows back: the audit must be quiet on an unchanged
    // panel, or every run would open an issue.
    const committed = readFileSync(
      join(catalogSyncDir(), "snapshots", "llm-openrouter-endpoints.json"),
      "utf8",
    )
    const snapshot = JSON.parse(committed) as { endpoints: Record<string, unknown[]> }
    const firstRoute = Object.keys(snapshot.endpoints).sort()[0]!
    const report = await runEndpointAudit({
      limit: 1,
      today: "2027-01-01",
      fetchJson: async () => ({ data: { endpoints: snapshot.endpoints[firstRoute] } }),
    })
    expect(report.compared).toBe(1)
    expect(report.drifted).toEqual([])
    expect(endpointAuditBreached(report)).toBe(false)
  })

  it("flags a host whose live price moved past the thresholds", async () => {
    const snapshot = JSON.parse(
      readFileSync(join(catalogSyncDir(), "snapshots", "llm-openrouter-endpoints.json"), "utf8"),
    ) as {
      endpoints: Record<string, Array<{ pricing?: { prompt?: string; completion?: string } }>>
    }
    const route = Object.keys(snapshot.endpoints).sort()[0]!
    const rows = snapshot.endpoints[route]!.map(row => ({ ...row }))
    const target = rows.find(row => Number(row.pricing?.prompt) > 0)!
    target.pricing = { ...target.pricing, prompt: String(Number(target.pricing!.prompt) * 4) }
    const report = await runEndpointAudit({
      limit: 1,
      today: "2027-01-01",
      fetchJson: async () => ({ data: { endpoints: rows } }),
    })
    expect(report.drifted).toHaveLength(1)
    expect(report.drifted[0]?.route).toBe(route)
    expect(report.drifted[0]?.drifted.map(move => move.field)).toEqual(["inputPer1M"])
    expect(endpointAuditBreached(report)).toBe(true)
  })

  it("treats an unreachable route as unchecked, never as a price move", async () => {
    const report = await runEndpointAudit({
      limit: 2,
      today: "2027-01-01",
      fetchJson: async () => {
        throw new Error("503 Service Unavailable")
      },
    })
    expect(report.compared).toBe(0)
    expect(report.drifted).toEqual([])
    expect(report.unreachable).toHaveLength(2)
  })

  it("reads panel ages from the fetched-at ledgers, and never calls a missing date fresh", async () => {
    const report = await runEndpointAudit({
      today: "2030-01-01",
      limit: 0,
      fetchJson: async () => {
        throw new Error("offline")
      },
    })
    // Every committed OpenRouter panel predates 2030 by years.
    expect(report.stale.length).toBeGreaterThan(0)
    expect(report.stale[0]?.verdict.state).toBe("stale")
    expect(report.thresholds).toEqual({ ratioFactor: 2, percentChange: 20, maxAgeDays: 30 })
  })
})
