---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

`cron_run` gains `wait` (default `true`): `wait: false` returns once the action is dispatched with `fired` and `sessionId`, leaving the observation and the ledger write in the background, and `fired: false` reports a run already in progress. An operator-stopped session is recorded with `reason: "stopped"` without counting as a job failure or auto-pausing. `cron_update` merges a partial action patch when its kind is unchanged. `POST /cron/:id/run` now also returns `fired` and `sessionId`, and `agentproto cron run` reports an already-running job instead of a stale result.
