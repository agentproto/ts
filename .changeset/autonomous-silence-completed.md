---
"@agentproto/runtime": patch
---

An autonomous turn that goes silent after its newest work frame was non-empty assistant text, with no tool call left open, now closes as `completed` instead of `watchdog-timeout`; `watchdog-timeout` stays when a tool call is still open or the last work frame was anything else (for example narration before a tool call or tool result).
