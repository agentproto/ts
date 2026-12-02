---
"@agentproto/runtime": minor
---

Opt-in counting mode for the `gh` PATH shim (`AGENTPROTO_GH_COUNT=1` on the daemon, off by default, independent of provenance). Each shimmed `gh` call appends one JSON line (session id, sub-command, bucket, endpoint template, exit code, duration) to `~/.agentproto/gh-calls.jsonl`, never full arguments, bodies or tokens, and is fail-open: any journal error leaves the real `gh` call untouched. `usage_rollup` with `githubEgress: true` gains `sessionJournal`, the per-session aggregation of that journal.
