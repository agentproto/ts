#!/usr/bin/env node
// Manual calibration of packages/pr-provenance-core/src/gh-buckets.ts. NEVER run in CI:
// it makes real GitHub calls with your gh login.
//
//   node scripts/calibrate-gh-buckets.mjs owner/repo <pr-number> [run-id]
//
// For each sub-command the daemon uses, runs it with GH_DEBUG=api and prints
// the endpoints gh called plus the x-ratelimit-resource header GitHub
// answered with, so the table can be checked against reality.
import { spawnSync } from "node:child_process"

const [repo, pr, runId] = process.argv.slice(2)
if (!repo || !pr) {
  console.error("usage: calibrate-gh-buckets.mjs owner/repo <pr-number> [run-id]")
  process.exit(2)
}
const cases = [
  ["api", `repos/${repo}/pulls/${pr}`],
  ["api", "graphql", "-f", "query={viewer{login}}"],
  ["api", "rate_limit"],
  ["auth", "token", "--hostname", "github.com"],
  ["pr", "view", pr, "-R", repo, "--json", "state"],
  ["pr", "diff", pr, "-R", repo],
  ["pr", "checks", pr, "-R", repo],
  ["pr", "list", "-R", repo, "--limit", "1"],
  ...(runId ? [["run", "view", runId, "-R", repo]] : []),
]
for (const args of cases) {
  const res = spawnSync("gh", args, { encoding: "utf8", env: { ...process.env, GH_DEBUG: "api" } })
  const err = res.stderr ?? ""
  const endpoints = [...err.matchAll(/^> (GET|POST) (\S+)/gm)].map(m => `${m[1]} ${m[2]}`)
  const resources = [...err.matchAll(/^< X-Ratelimit-Resource: (\S+)/gim)].map(m => m[1])
  console.log(JSON.stringify({ cmd: args[0] + " " + (args[0] === "api" ? args[1] : args[1]), endpoints, resources, exit: res.status }))
}
