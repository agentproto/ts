---
"@agentproto/runtime": patch
---

Split the spawn module: per-profile auth, MCP mounts and the sandbox boot block now live in their own modules under `session-spawn/`. No behaviour change; existing exports are re-exported from the same path.
