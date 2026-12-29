---
"@agentproto/manifest": patch
"@agentproto/mcp-server": patch
---

Preserve existing manifests when create targets an occupied path. Return an `already_exists` error that directs callers to the update verb.
