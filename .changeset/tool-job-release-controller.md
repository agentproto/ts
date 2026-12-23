---
"@agentproto/runtime": patch
---

A settled tool job no longer keeps its abort controller. A detached job stays in the registry for its 24 h retention window, and the abort listener its run registered closes over the whole call: for a detached MCP call, the per-request MCP server (about 6.7 MB each). The daemon kept every one of them for a day. The controller is now released when the job settles; `cancel`, `timeOut` and `cancelAllForCaller` still abort a running job.
