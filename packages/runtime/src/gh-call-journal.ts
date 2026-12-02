/**
 * Reader for the `gh` shim's call journal (see `gh-provenance-shim.ts`,
 * counting mode). One JSON object per line; this folds the lines of a window
 * into per-session counts, in the same bucket vocabulary as `gh-buckets.ts`
 * and `EgressMeter`, so the daemon's own counts and the sessions' can be read
 * side by side. Tolerant by design: a missing file, a torn or foreign line is
 * skipped, never thrown.
 */

import { readFile } from "node:fs/promises"

import { defaultGhCountLogPath } from "./gh-provenance-shim.js"

export interface GhJournalSessionRow {
  total: number
  byBucket: Record<string, number>
  byCommand: Record<string, number>
  errors: number
}

export interface GhJournalReport {
  source: "github"
  /** Session key `(none)` = calls made outside any session. */
  windowMs: number
  total: number
  byBucket: Record<string, number>
  bySession: Record<string, GhJournalSessionRow>
}

const NO_SESSION = "(none)"

export function aggregateGhJournal(text: string, windowMs: number, now = Date.now()): GhJournalReport {
  const from = now - windowMs
  const report: GhJournalReport = { source: "github", windowMs, total: 0, byBucket: {}, bySession: {} }
  for (const line of text.split("\n")) {
    if (!line) continue
    let rec: { t?: unknown; session?: unknown; command?: unknown; bucket?: unknown; exit?: unknown }
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof rec.t !== "string" || typeof rec.bucket !== "string" || typeof rec.command !== "string") continue
    const at = Date.parse(rec.t)
    if (!Number.isFinite(at) || at < from || at > now + 60_000) continue
    const sid = typeof rec.session === "string" && rec.session ? rec.session : NO_SESSION
    const row = (report.bySession[sid] ??= { total: 0, byBucket: {}, byCommand: {}, errors: 0 })
    row.total++
    row.byBucket[rec.bucket] = (row.byBucket[rec.bucket] ?? 0) + 1
    row.byCommand[rec.command] = (row.byCommand[rec.command] ?? 0) + 1
    if (rec.exit !== 0) row.errors++
    report.total++
    report.byBucket[rec.bucket] = (report.byBucket[rec.bucket] ?? 0) + 1
  }
  return report
}

/** Read and aggregate the journal. Never throws: unreadable ⇒ empty report. */
export async function readGhJournal(
  windowMs: number,
  opts: { path?: string; now?: number } = {},
): Promise<GhJournalReport> {
  let text = ""
  try {
    text = await readFile(opts.path ?? defaultGhCountLogPath(), "utf8")
  } catch {
    // no journal yet
  }
  return aggregateGhJournal(text, windowMs, opts.now)
}
