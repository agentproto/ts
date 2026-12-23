---
"@agentproto/runtime": patch
---

The background-job and tool-job registries gain `idle()`, which resolves once every record write queued so far (on detach, settle or move) has landed. A caller that removes the jobs directory can await it first instead of racing a write still in flight.
