---
"@agentproto/runtime": minor
---

`conversation_run` and `jury_run` with `wait: true` can now detach like other long tool calls. Past the detach threshold the caller gets a job id and is prompted with the same report a blocking call would have returned (a failed run is reported as an error); the run id is in that report. A call without `wait` is unchanged and still returns the run id at once. `tool_job_cancel` ends the job, not the run: stop the run with `conversation_cancel` or `jury_cancel`. After a daemon restart the job is reported `host-restart` and the run reads `interrupted`; continue it with `resume`. For a host with no detach configuration, the built-in default `auto` now applies to these two calls when they wait, so a long wait returns a job id instead of blocking; set `tools.detach` to `never` for either tool to keep the old behaviour.
