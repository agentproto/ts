---
"@agentproto/runtime": patch
---

`device_prompt` with `wait: true` and `app_run` with a `sequence` (and `wait` not `false`) can now detach like other long calls: past the threshold the call answers with a job id and one report follows with the normal result. `tool_job_cancel` ends the device poll at once (the prompt was already sent and the remote turn goes on) and stops a sequence before it spawns another agent, leaving the running session alone and recording the run as `cancelled`. An unconfigured host is unchanged: the host default is still `never`, and a call that does not wait never detaches.
