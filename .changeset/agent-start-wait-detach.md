---
"@agentproto/runtime": patch
---

`agent_start` with `wait: true` and a `prompt` now detaches like the other long calls: when it comes from an agent session the daemon can wake (on a mount with `tool_job_get`) and the first turn runs past the threshold (15 s by default), it returns a job id and the report brings the usual answer (`id`, `output`). The child keeps running meanwhile; `tool_job_cancel` does not stop it (`stopped: false`), `agent_kill` does. A call with `wait: false` is unchanged, and `detach: "never"`, `tools.detach` or an external client keep the blocking call. For an unconfigured host this changes the behaviour of a waiting `agent_start` made by a wakeable session.
