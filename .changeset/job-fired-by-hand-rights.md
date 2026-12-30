---
"@agentproto/runtime": patch
---

A job acts with its own rights, however it is started. `cron_run`, `POST /cron/:id/run`, `routine_trigger`, `POST /routine-defs/:id/trigger`, a manual heartbeat tick and a reaction to an event emitted by a request (event routines, `on:` bindings) no longer carry the proof of the owner, a paired device, a session, an orchestrator scope or an app into the run. Who may fire a job is unchanged. A routine of an isolated app is fired by hand from that app only.
