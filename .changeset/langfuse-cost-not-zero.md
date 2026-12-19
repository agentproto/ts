---
"@agentproto/runtime": patch
---

Langfuse generations are no longer pinned to cost 0 when the runtime's usage snapshot reports a zero cost. `recordUsageSnapshot` now emits `costDetails` only for a strictly positive `costUsd`: usage.ts reports 0 for routes it cannot price (opencode-go, opencode zen), and Langfuse takes an explicit cost as authoritative instead of pricing the model, so those generations were billed at 0 despite the project pricing the model. A positive runtime cost still wins; token usage is unaffected and still sent at zero cost.
