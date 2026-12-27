---
"@agentproto/acp": patch
---

A turn whose ACP agent sent final assistant text and then went silent with no tool call still open now closes as `completed` instead of `watchdog-timeout`; the watchdog reason stays for a real stall (no text, an open tool call, or a non-text last work frame such as a tool result or a permission prompt).
