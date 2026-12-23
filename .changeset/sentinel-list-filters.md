---
"@agentproto/sentinel": minor
"@agentproto/runtime": patch
"@agentproto/cli": patch
"@agentproto/skill-pack-agentproto": patch
---

`sentinel_list`, `GET /sentinels` and `agentproto sentinel list` take filters `sessionId`, `status` and `subject` (AND), leave expired records out unless asked for (`status` naming them, or `includeEnded`), return the newest 50 by default (`limit`, `0` = no cut) and say what they left out (`total`, `endedOmitted`, `truncated`). `feeds` is returned by `sentinel_list` only when no filter is given, or with `includeFeeds`. `agentproto sentinel list --json` still prints the bare array and writes what was left out to stderr.

`sentinel_watch` (create and join, MCP and `POST /sentinels`) drops empty or blank names from `types` before anything is stored or checked, so `types: [""]` behaves like no types given instead of storing a watch that never matches.
