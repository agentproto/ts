---
"@agentproto/runtime": minor
---

Tool-call detach, wrapper and tools: a registration proxy on the per-request MCP server (installed only for a trusted caller session, on top of the deny gate) lets a long tool call return a job id after a threshold while the work continues, with the caller woken by a report. Adds the `tool_job_get`, `tool_job_list` and `tool_job_cancel` tools, an optional `detach` argument on the long-work tools, and a longer (30 min) inner timeout for imported MCP calls that may detach. This changes behaviour on an unconfigured host: the built-in list (`command_execute`, `mcp_imported_call`, `app_tool_call`, exposed app tools) is `auto` at 15 s for wakeable agent sessions, even with the host default at `never`. Set `tools.detach` to `never` per tool to keep the blocking call.
