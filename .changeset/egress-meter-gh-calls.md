---
"@agentproto/runtime": minor
"@agentproto/sentinel": minor
"@agentproto/worktree": minor
"@agentproto/pr-outcome": patch
"@agentproto/cli": patch
---

Count the daemon's GitHub CLI calls. All daemon `gh` calls now go through one labelled runner factory feeding an `EgressMeter` (bucket per sub-command, `unknown` bucket for unlisted ones), reconciled every 5 minutes against `gh api rate_limit`. `usage_rollup` gains `githubEgress: true` (top callers per bucket plus the unattributed share). `@agentproto/worktree` exposes `setGhExecutor`. `scripts/calibrate-gh-buckets.mjs` is a manual calibration tool.
