import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  auditBlindSpots,
  classifyAuditRun,
  formatAuditOutcome,
  readAuditReport,
} from "../audit-outcome.js"
import type { EndpointAuditReport } from "../endpoint-audit-run.js"

/** A report with nothing in it: every rule is quiet. */
function clean(overrides: Partial<EndpointAuditReport> = {}): EndpointAuditReport {
  return {
    asOf: "2027-01-02",
    compared: 400,
    unreachable: [],
    uncheckable: [],
    partial: [],
    ageGaps: [],
    drifted: [],
    stale: [],
    unknownAge: [],
    thresholds: { ratioFactor: 2, percentChange: 20, maxAgeDays: 30 },
    ...overrides,
  }
}

function writeReport(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "catalog-outcome-"))
  const path = join(dir, "report.json")
  writeFileSync(path, content)
  return path
}

describe("classifyAuditRun — a crash is never a price claim", () => {
  it("does not read a crash as drift, even with the exit code drift uses", () => {
    // The dangerous case: the tool dies before writing anything, and node still
    // exits 1. Claiming "a published price moved" here would send a reviewer
    // after a number nobody measured.
    const verdict = classifyAuditRun({ exitCode: 1, report: undefined })
    expect(verdict.outcome).toBe("did-not-run")
    expect(verdict.reasons[0]).toContain("exited 1")
  })

  it("does not read exit 1 as drift when the report shows nothing drifted", () => {
    expect(classifyAuditRun({ exitCode: 1, report: clean() })).toEqual({
      outcome: "did-not-run",
      reasons: ["the audit exited 1 but its report shows nothing drifted or stale"],
    })
  })

  it("treats the codes it never emits as did-not-run", () => {
    expect(classifyAuditRun({ exitCode: 127, report: undefined }).outcome).toBe("did-not-run")
    expect(classifyAuditRun({ exitCode: 127, report: clean() }).outcome).toBe("did-not-run")
    expect(classifyAuditRun({ exitCode: -1, report: clean() }).outcome).toBe("did-not-run")
  })

  it("calls a real breach a breach", () => {
    const report = clean({
      drifted: [
        {
          route: "vendor/model",
          drifted: [
            {
              tag: "host-a",
              field: "inputPer1M",
              before: 1,
              after: 4,
              ratio: 4,
              percentChange: 300,
              appeared: false,
            },
          ],
        },
      ],
    })
    expect(classifyAuditRun({ exitCode: 1, report })).toEqual({ outcome: "breach", reasons: [] })
  })
})

describe("classifyAuditRun — a clean run and a partial one", () => {
  it("calls exit 0 with a usable report clean", () => {
    expect(classifyAuditRun({ exitCode: 0, report: clean() })).toEqual({
      outcome: "clean",
      reasons: [],
    })
  })

  it("names what an incomplete run could not check", () => {
    const report = clean({
      unreachable: ["vendor/a", "vendor/b"],
      uncheckable: [{ route: "vendor/c", reason: "no-readable-hosts", rows: 2 }],
      partial: [{ route: "vendor/d", readable: 3, unreadable: 1 }],
      ageGaps: [
        { source: "openrouter", ledger: "ledger/llm-openrouter-endpoints.json", reason: "ledger-missing" },
      ],
      unknownAge: [
        {
          source: "openrouter",
          route: "vendor/e",
          asOf: null,
          verdict: { state: "unknown", ageDays: null },
        },
      ],
    })
    const verdict = classifyAuditRun({ exitCode: 2, report })
    expect(verdict.outcome).toBe("incomplete")
    expect(verdict.reasons).toEqual([
      "2 route(s) the router did not answer for",
      "1 route(s) whose live panel carried nothing readable",
      "1 route(s) compared on part of their rows only",
      "age not verified (ledger/llm-openrouter-endpoints.json is missing)",
      "1 panel(s) with no date",
    ])
  })

  it("still says something when an incomplete run names no reason", () => {
    expect(classifyAuditRun({ exitCode: 2, report: clean() }).reasons).toEqual([
      "the run reported an incomplete check with no reason",
    ])
  })
})

describe("readAuditReport — only a report we can trust", () => {
  it("reads a report this package wrote", () => {
    const path = writeReport(JSON.stringify(clean()))
    expect(readAuditReport(path)).toEqual(clean())
  })

  it("refuses a missing file, an unparseable one, and a non-report payload", () => {
    expect(readAuditReport(join(tmpdir(), "catalog-outcome-does-not-exist.json"))).toBeUndefined()
    expect(readAuditReport(writeReport("{ not json"))).toBeUndefined()
    expect(readAuditReport(writeReport("null"))).toBeUndefined()
    // A crash often leaves a stack or a JSON error blob behind: not a report.
    expect(readAuditReport(writeReport('{"error":"ENOENT dist/bin.mjs"}'))).toBeUndefined()
    expect(readAuditReport(writeReport(JSON.stringify({ ...clean(), drifted: undefined })))).toBeUndefined()
  })
})

describe("the lines a workflow reads back", () => {
  it("prints outcome and reasons on their own lines", () => {
    const text = formatAuditOutcome(classifyAuditRun({ exitCode: 0, report: clean() }))
    expect(text).toBe("outcome=clean\nreasons=\n")
  })

  it("joins several blind spots so one line stays one line", () => {
    const report = clean({ unreachable: ["vendor/a"], unknownAge: [
      { source: "openrouter", route: "vendor/b", asOf: null, verdict: { state: "unknown", ageDays: null } },
    ] })
    const text = formatAuditOutcome(classifyAuditRun({ exitCode: 2, report }))
    expect(text.split("\n")).toHaveLength(3)
    expect(text).toContain(
      "reasons=1 route(s) the router did not answer for; 1 panel(s) with no date",
    )
  })

  it("keeps the blind-spot wording in one place", () => {
    expect(auditBlindSpots(clean())).toEqual([])
  })
})
