---
"@agentproto/runtime": patch
---

An autonomous turn that goes silent after producing text with no tool call left open now closes as `completed` instead of `watchdog-timeout`; `watchdog-timeout` stays for a turn with an open tool call or with no text at all.
