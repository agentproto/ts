#!/usr/bin/env node
// Completes a pass with its report, updates the index and the waiting list.
// Usage: run-record.mjs <run-id> '<report json>'
import { assertReportSize, recordRun } from "../lib/runs.mjs"
import { appDataDir, main } from "./cli-util.mjs"

await main(async () => {
  const [id, raw] = process.argv.slice(2)
  if (!id || raw === undefined) throw new Error("usage: run-record.mjs <run-id> <report-json>")
  assertReportSize(Buffer.byteLength(raw))
  let report
  try {
    report = JSON.parse(raw)
  } catch {
    throw new Error("the report is not valid JSON")
  }
  const run = await recordRun(appDataDir(), id, report)
  return { id: run.id, status: run.status, finished_at: run.finished_at, reached_mailbox: run.reached_mailbox }
})
