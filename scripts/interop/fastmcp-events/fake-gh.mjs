#!/usr/bin/env node
// A stand-in `gh` for the local-gh sentinel provider: answers `gh auth status` and the three
// REST reads of a pull request from a JSON state file ($FAKE_GH_STATE), so a test can change
// the "PR" (new head sha, new review, closed) and watch the daemon turn it into events.
import { readFileSync, appendFileSync } from "node:fs"
const args = process.argv.slice(2)
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${new Date().toISOString()} ${args.join(" ")}\n`)
const state = () => JSON.parse(readFileSync(process.env.FAKE_GH_STATE, "utf8"))
const out = v => process.stdout.write(JSON.stringify(v))
if (args[0] === "auth") process.exit(0)
if (args[0] !== "api") {
  console.error(`fake-gh: unsupported ${args.join(" ")}`)
  process.exit(1)
}
const path = (args.find(a => a.startsWith("repos/")) ?? "").split("?")[0]
const s = state()
if (/\/pulls\/\d+$/.test(path)) out({ state: s.state, merged_at: null, head: { sha: s.sha, ref: "feature" } })
else if (/\/pulls\/\d+\/reviews$/.test(path)) out(s.reviews)
else if (/\/check-runs$/.test(path)) out({ check_runs: [{ name: "build", conclusion: "success" }] })
else {
  console.error(`fake-gh: unsupported path ${path}`)
  process.exit(1)
}
