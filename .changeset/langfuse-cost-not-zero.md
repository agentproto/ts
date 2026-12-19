---
"@agentproto/runtime": patch
---

Langfuse generations are no longer pinned to cost 0 when a session reports a zero cost. Both egress paths now emit `costDetails` only for a strictly positive cost: `recordUsageSnapshot`, and the `usage_update` → `turn-end` update. The usage reader reports 0 for routes it cannot price (opencode-go, opencode zen) and `applyUsageRead` synthesizes a `usage_update` frame from it, so an explicit 0 was reaching Langfuse, which takes it as authoritative instead of pricing the model; a later update omitting the field cannot clear it back. A positive runtime cost still wins on both paths, token usage is unaffected, and a snapshot whose only content was a zero cost no longer enqueues an id-only update.
