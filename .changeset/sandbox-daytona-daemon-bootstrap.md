---
"@agentproto/sandbox": minor
"@agentproto/sandbox-daytona": patch
---

Add a `detached-process` supervisor strategy to the shared `bootstrapDaemon` helper (provider-managed process handle, env passed directly, no env file, `requireAuth: false`) and use the helper for `@agentproto/sandbox-daytona`'s CLI install, setup commands and health probes. Daytona keeps its SDK `process.start` daemon handle, preview-URL exposure and persistent sandbox lifecycle; provider behavior is unchanged.
