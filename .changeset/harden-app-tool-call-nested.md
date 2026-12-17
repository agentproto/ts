---
"@agentproto/runtime": patch
---

Refuse nested `app_tool_call` meta-calls in the app tool-call gateway as defense in depth, and cover the app UI tool-call route's unwrap refusal with regression tests including a device token scoped to a single app.
