/**
 * Reader for the `gh` shim's call journal (see `gh-provenance-shim.ts`,
 * counting mode). One JSON object per line; this folds the lines of a window
 * into per-session counts, in the same bucket vocabulary as `gh-buckets.ts`
 * and `EgressMeter`, so the daemon's own counts and the sessions' can be read
 * side by side. Tolerant by design: a missing file, a torn or foreign line is
 * skipped, never thrown.
 */

import { open } from "node:fs/promises"

import { defaultGhCountLogPath } from "./gh-provenance-shim.js"

export interface GhJournalSessionRow {
  total: number
  byBucket: Record<string, number>
  byCommand: Record<string, number>
  errors: number
}

export interface GhJournalReport {
  source: "github"
  windowMs: number
  total: number
  byBucket: Record<string, number>
  /** Per session id; key `(none)` = calls made outside any session. */
  bySession: Record<string, GhJournalSessionRow>
  /** Extra calls the provenance shim made itself (`side: true`); not in `total`. */
  sideTotal: number
}

const NO_SESSION = "(none)"

export function aggregateGhJournal(text: string, windowMs: number, now = Date.now()): GhJournalReport {
  const from = now - windowMs
  const report: GhJournalReport = { source: "github", windowMs, total: 0, byBucket: {}, bySession: {}, sideTotal: 0 }
  for (const line of text.split("\n")) {
    if (!line) continue
    let rec: { t?: unknown; session?: unknown; command?: unknown; bucket?: unknown; exit?: unknown; side?: unknown }
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof rec.t !== "string" || typeof rec.bucket !== "string" || typeof rec.command !== "string") continue
    const at = Date.parse(rec.t)
    if (!Number.isFinite(at) || at < from || at > now + 60_000) continue
    if (rec.side === true) {
      report.sideTotal++
      continue
    }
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

/** Most bytes read from one journal file (its tail: lines are time-ordered). */
export const GH_JOURNAL_MAX_READ_BYTES = 40 * 1024 * 1024

async function readTail(path: string, maxBytes: number): Promise<string> {
  const fh = await open(path, "r")
  try {
    const { size } = await fh.stat()
    const len = Math.min(size, maxBytes)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, size - len)
    const text = buf.toString("utf8")
    // A tail cut mid-line starts with a torn fragment; drop it.
    return len < size ? text.slice(text.indexOf("\n") + 1) : text
  } finally {
    await fh.close()
  }
}

/** Read and aggregate the journal. Never throws: unreadable ⇒ empty report. */
export async function readGhJournal(
  windowMs: number,
  opts: { path?: string; now?: number; maxReadBytes?: number } = {},
): Promise<GhJournalReport> {
  const path = opts.path ?? defaultGhCountLogPath()
  const max = opts.maxReadBytes ?? GH_JOURNAL_MAX_READ_BYTES
  let text = ""
  // Rotated generation first (older), then the live file; either may be absent.
  for (const f of [`${path}.1`, path]) {
    try {
      text += (await readTail(f, max)) + "\n"
    } catch {
      // no journal yet
    }
  }
  return aggregateGhJournal(text, windowMs, opts.now)
}
