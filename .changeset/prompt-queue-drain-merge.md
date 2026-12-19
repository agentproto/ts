---
"@agentproto/runtime": minor
---

Fuse same-source plain prompts at queue drain: consecutive queued prompts from the same source dispatch as ONE turn (bounded to `MERGED_PROMPT_MAX_ITEMS` messages / `MERGED_PROMPT_MAX_CHARS` characters, same `system` slice), while a "Send now" delivery (`onlyId`) still runs exactly one item. The tickets of fused prompts start and end with the turn that absorbed them, so blocking senders and the AIP-78 task projection see the turn's own outcome.
