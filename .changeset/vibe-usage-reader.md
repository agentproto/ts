---
"@agentproto/cli": minor
"@agentproto/runtime": patch
---

A `mistral-vibe` session now reports its reasoning tokens, and its tokens mid-turn.

Its ACP frames carry cumulative input/output/cache counts at turn end only, and never a reasoning count — so the reasoning throughput the plan measures could not be derived for that harness, and a long turn showed nothing until it closed. Vibe's own journal records one usage block per completion, `reasoning_tokens` included, so `readVibeUsage` reads it: `<VIBE_HOME>/logs/session/unified/<adapterSessionId>/journal/*.jsonl`, one `action_result` record per completion. Vibe counts reasoning inside `output_tokens` (no completion in a large corpus has reasoning above output), so the reader declares `outputIncludesReasoning: true`; and since `input_tokens` is the whole prompt a completion sent, the cache-read and cache-write parts are split out of it into `cacheReadTokens` / `cacheWriteTokens`, leaving `tokensIn` as uncached input like every other reader's — the same tokens cannot be priced twice. Only `completion_succeeded` rows count.

`accounts/terminal-usage.ts`'s module doc is corrected in passing: it stated that Vibe writes no per-session token journal, which this reader disproves.

Reads are incremental and rotation-aware: each journal file keeps a byte offset and its own running sum, only complete lines are consumed, and a file Vibe rotates away has its tokens kept instead of dropped. They are also overlap-safe — the daemon's live poller and a turn-end refresh can both be mid-read, so a refresh derives a new state instead of mutating the one the other call holds, and commits it only if nobody committed in between; the same bytes are never folded twice. No journal, or a journal whose usage shape is not recognised, reads as no usage at all — never as zeros.
