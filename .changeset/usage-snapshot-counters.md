---
"@agentproto/runtime": minor
---

Usage snapshots keep their activity and context counters end to end. The durable `usage_snapshot` reader now projects `turns`, `toolCalls`, `durationMs`, `contextSize` and `contextUsed` alongside the cost and token fields it already kept (absent fields stay absent, never zero), and the persisted snapshot cache version is bumped so an old cached projection is re-read. The usage journal's `usage` block carries every cumulative counter the snapshot line records: the same five fields plus the generation/text/reasoning wall counters and `outputIncludesReasoning` / `textTokens`, with money still written as decimal strings.
