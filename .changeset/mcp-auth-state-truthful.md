---
"@agentproto/runtime": patch
---

Make imported MCP OAuth failures truthful: an explicit refresh-token refusal is reported as disconnected and requiring sign-in, while a transient token-endpoint failure keeps the stored tokens and reports the service as temporarily unavailable.
