#!/usr/bin/env node
// Opens a triage pass in the `started` state and prints it as JSON.
// Usage: run-open.mjs [--source pass|imported] [--run-ref <ref>]
import { openRun } from "../lib/runs.mjs"
import { appDataDir, flag, main } from "./cli-util.mjs"

await main(async () => {
  const args = process.argv.slice(2)
  const run = await openRun(appDataDir(), { source: flag(args, "--source"), run_ref: flag(args, "--run-ref") })
  return { id: run.id, started_at: run.started_at, status: run.status, source: run.source }
})
