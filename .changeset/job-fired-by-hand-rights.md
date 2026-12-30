---
"@agentproto/runtime": patch
---

A job fired by hand has the rights of the job. `cron_run`, `POST /cron/:id/run`, `routine_trigger`, `POST /routines/:id/trigger` and a manual heartbeat tick no longer carry the caller's proof into the run, which is answered as the automatic run is. Who may fire a job is unchanged.
