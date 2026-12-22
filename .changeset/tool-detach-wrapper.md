---
"@agentproto/runtime": minor
---

Tool-call detach, wrapper and tools: a registration proxy on the per-request MCP server (installed only for a trusted caller session, on top of the deny gate) lets a long tool call return a job id after a threshold while the work continues, with the caller woken by a report. Adds the `tool_job_get`, `tool_job_list` and `tool_job_cancel` tools, an optional `detach` argument on the long-work tools, and a longer inner timeout for imported MCP calls that may detach. Off by default (host default `never`).
