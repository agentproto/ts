---
"@agentproto/runtime": patch
---

Attribute a codex session's MCP calls to its daemon session. A stdio bridge dialed by a daemon-spawned codex session stamps the caller as `codex:<thread>`; the daemon now maps that claim to the one session whose `adapterSessionId` is the thread, so node-scoped tools and `message_parent` work. An unknown or ambiguous thread stays an external claim.
