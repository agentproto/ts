---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

**Default change:** `POST /sessions/:id/handoff` now stops the source session unless `keepSource: true`.

`sessions handoff` (CLI and `POST /sessions/:id/handoff`) now goes through `performSessionHandoff`: the source session is stopped once the new one runs (`--keep-source` to keep it), crons are re-pointed and orchestrator scopes transferred. The original spawn request (skills, secrets, model policy, tool filters, budgets, restart policy, orchestrator) is stored on the session and replayed on the successor, MCP servers from the source harness's own config are carried when the target harness accepts them (otherwise listed as warnings), and sandbox, browser and cloud sessions are refused with a pointer to `sessions migrate`.
