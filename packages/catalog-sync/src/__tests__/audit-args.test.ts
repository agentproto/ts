import { describe, expect, it } from "vitest"

import { parseAuditArgs } from "../audit-args.js"

/** Narrow to the failure branch so a test can read the message. */
function failure(argv: string[]): string {
  const parsed = parseAuditArgs(argv)
  if (parsed.ok) throw new Error(`expected a refusal, got ${JSON.stringify(parsed)}`)
  return parsed.error
}

describe("audit-endpoints flags", () => {
  it("reads every documented flag", () => {
    const parsed = parseAuditArgs([
      "--json",
      "--limit",
      "5",
      "--ratio",
      "3",
      "--percent",
      "10",
      "--max-age-days",
      "7",
    ])
    expect(parsed).toEqual({
      ok: true,
      args: {
        json: true,
        options: { limit: 5, ratioFactor: 3, percentChange: 10, maxAgeDays: 7 },
      },
    })
  })

  it("takes bare defaults when no flag is given", () => {
    expect(parseAuditArgs([])).toEqual({ ok: true, args: { json: false, options: {} } })
  })

  it("accepts --limit 0, which the run reads as every route", () => {
    const parsed = parseAuditArgs(["--limit", "0"])
    expect(parsed).toEqual({ ok: true, args: { json: false, options: { limit: 0 } } })
  })

  it("reads --report as a path to render, not as a number", () => {
    expect(parseAuditArgs(["--report", "/tmp/endpoint-audit.json"])).toEqual({
      ok: true,
      args: { json: false, options: { report: "/tmp/endpoint-audit.json" } },
    })
  })

  it("refuses --report without a path", () => {
    expect(failure(["--report"])).toContain("--report")
    expect(failure(["--report", "--json"])).toContain("--report")
  })

  it("refuses an unknown flag instead of mistaking it for a positional no-op", () => {
    // A typo must fail the job: silently auditing with defaults is how a
    // scheduled check stops checking anything.
    expect(failure(["--jsno"])).toContain("--jsno")
  })

  it("refuses a stray positional argument", () => {
    expect(failure(["5"])).toContain("5")
  })

  it("refuses a flag that is missing its value", () => {
    expect(failure(["--limit"])).toContain("--limit")
  })

  it("refuses a threshold of zero", () => {
    expect(failure(["--ratio", "0"])).toContain("--ratio")
    expect(failure(["--max-age-days", "-3"])).toContain("--max-age-days")
  })
})
