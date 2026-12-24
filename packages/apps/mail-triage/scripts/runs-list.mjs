#!/usr/bin/env node
// Lists passes (newest first) with the totals and the health of the history.
// Usage: runs-list.mjs [--from ISO] [--to ISO] [--family id] [--failed-only]
//                      [--limit n] [--cursor c]
import { listRuns } from "../lib/runs.mjs"
import { appDataDir, flag, main } from "./cli-util.mjs"

await main(async () => {
  const args = process.argv.slice(2)
  const limit = flag(args, "--limit")
  return listRuns(appDataDir(), {
    from: flag(args, "--from"),
    to: flag(args, "--to"),
    family: flag(args, "--family"),
    failed_only: args.includes("--failed-only"),
    limit: limit === undefined ? undefined : Number(limit),
    cursor: flag(args, "--cursor"),
  })
})
