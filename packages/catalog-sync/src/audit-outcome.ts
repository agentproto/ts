/**
 * What a `catalog-sync audit-endpoints` run actually PROVED, for a scheduled
 * job that has to decide what to tell a reviewer.
 *
 * The exit code alone is not evidence. A crash, a missing build, an uncaught
 * exception or a report that never got written all leave a non-zero status, and
 * calling any of those "the published prices moved" sends someone after a price
 * nobody measured. So the verdict is read from the report on disk, and the exit
 * code is only trusted once that file has the shape of an audit report.
 *
 * The four outcomes are deliberately distinct:
 *
 *   clean        every rule it could check is inside its threshold.
 *   breach       a price moved past the thresholds, or a panel went stale.
 *   incomplete   it ran, but could not check everything (see the reasons).
 *   did-not-run  nothing here is evidence about prices at all.
 *
 * Nothing here fetches: it reads a report the audit already wrote.
 */

import { readFileSync } from "node:fs"

import type { EndpointAuditReport } from "./endpoint-audit-run.js"

export type AuditOutcome = "clean" | "breach" | "incomplete" | "did-not-run"

export interface AuditOutcomeVerdict {
  outcome: AuditOutcome
  /** What was left unchecked, in plain words. Empty when nothing was. */
  reasons: string[]
}

/** Fields this module reads: a payload without them is not a report we trust. */
function hasReportShape(report: unknown): report is EndpointAuditReport {
  if (!report || typeof report !== "object" || Array.isArray(report)) return false
  const candidate = report as Record<string, unknown>
  const lists = [
    "unreachable",
    "uncheckable",
    "partial",
    "ageGaps",
    "drifted",
    "stale",
    "unknownAge",
  ] as const
  for (const key of lists) {
    if (!Array.isArray(candidate[key])) return false
  }
  const thresholds = candidate["thresholds"]
  return (
    typeof thresholds === "object" &&
    thresholds !== null &&
    typeof (thresholds as { ratioFactor?: unknown }).ratioFactor === "number"
  )
}

/** The report a previous run wrote, or `undefined` when there is none usable. */
export function readAuditReport(path: string): EndpointAuditReport | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    return hasReportShape(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Plain-words list of what this report could not check. */
export function auditBlindSpots(report: EndpointAuditReport): string[] {
  const blind = (reason: "no-readable-hosts" | "no-published-hosts"): number =>
    report.uncheckable.filter(row => row.reason === reason).length
  const reasons: string[] = []
  if (report.unreachable.length > 0) {
    reasons.push(`${report.unreachable.length} route(s) the router did not answer for`)
  }
  if (blind("no-readable-hosts") > 0) {
    reasons.push(
      `${blind("no-readable-hosts")} route(s) whose live panel carried nothing readable`,
    )
  }
  if (blind("no-published-hosts") > 0) {
    reasons.push(`${blind("no-published-hosts")} route(s) we published no priced host for`)
  }
  if (report.partial.length > 0) {
    reasons.push(`${report.partial.length} route(s) compared on part of their rows only`)
  }
  for (const gap of report.ageGaps) {
    reasons.push(`age not verified (${gap.ledger} is missing)`)
  }
  if (report.unknownAge.length > 0) {
    reasons.push(`${report.unknownAge.length} panel(s) with no date`)
  }
  return reasons
}

/**
 * Verdict for one run. An exit code this command never emits, or a report that
 * contradicts it, is `did-not-run`: silence is the only honest answer about a
 * measurement we cannot show.
 */
export function classifyAuditRun(input: {
  exitCode: number
  report: EndpointAuditReport | undefined
}): AuditOutcomeVerdict {
  const { exitCode, report } = input
  if (report === undefined) {
    return {
      outcome: "did-not-run",
      reasons: [`no usable report on disk (the audit exited ${exitCode})`],
    }
  }
  if (exitCode === 0) return { outcome: "clean", reasons: [] }
  if (exitCode === 1) {
    // Exit 1 promises a breach. A report that shows none means the status came
    // from somewhere else, so it is not a price claim.
    if (report.drifted.length === 0 && report.stale.length === 0) {
      return {
        outcome: "did-not-run",
        reasons: ["the audit exited 1 but its report shows nothing drifted or stale"],
      }
    }
    return { outcome: "breach", reasons: [] }
  }
  if (exitCode === 2) {
    const reasons = auditBlindSpots(report)
    return {
      outcome: "incomplete",
      reasons: reasons.length > 0 ? reasons : ["the run reported an incomplete check with no reason"],
    }
  }
  return {
    outcome: "did-not-run",
    reasons: [`the audit exited ${exitCode}, which it never emits for a finished run`],
  }
}

/** `outcome=…` and `reasons=…` lines, for a workflow step to read back. */
export function formatAuditOutcome(verdict: AuditOutcomeVerdict): string {
  return `outcome=${verdict.outcome}\nreasons=${verdict.reasons.join("; ")}\n`
}
