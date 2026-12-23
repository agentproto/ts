---
"@agentproto/runtime": patch
---

Restarting, migrating or continuing a session fresh no longer cancels its open tool jobs and drops their pending reports: they move to the successor session, which gets the one report per job. This runs on the registry's `continued` retirement event, before any kill, so a restart that leaves the old row alive (sandbox) is covered too. Wait adapters read the caller from the job at the moment of use and may declare an optional `retarget(job, fromSessionId)`; `approval_wait` re-points its persisted wake target with it. A host that never enables tool-call detach has no open jobs and sees no change.
