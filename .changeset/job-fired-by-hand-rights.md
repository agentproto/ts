---
"@agentproto/runtime": patch
---

A job fired by hand has the rights of the job. `cron_run`, `POST /cron/:id/run`, `routine_trigger`, `POST /routine-defs/:id/trigger` and a manual heartbeat tick no longer carry the proof of the owner, a paired device, a session, an orchestrator scope or an app into the run, which is then answered as the automatic run is. Who may fire a job is unchanged. A routine of an isolated app is fired by hand from that app only.
