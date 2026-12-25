#!/usr/bin/env node
// Notes that a pass was undone in the mailbox, in the pass file and in the index.
// Usage: run-undo-record.mjs <run-id> '<[{"id":"family","restored":3}]>'
import { recordUndo } from "../lib/runs.mjs"
import { appDataDir, main } from "./cli-util.mjs"

await main(async () => {
  const [id, raw] = process.argv.slice(2)
  if (!id || raw === undefined) throw new Error("usage: run-undo-record.mjs <run-id> <families-json>")
  let families
  try {
    families = JSON.parse(raw)
  } catch {
    throw new Error("the families are not valid JSON")
  }
  const run = await recordUndo(appDataDir(), id, families)
  return { id: run.id, status: run.status, undone_at: run.undone_at }
})
