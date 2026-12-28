---
"@agentproto/runtime": minor
---

An adapter can report its own per-generation model usage, and the daemon records it.

`UsageReadResult` gains `generations`: one row per model generation, as the harness's own record describes it — its native id, start and end, `tokensOut`, `reasoningTokens`, whether reasoning sits inside that count, and the first and last text and reasoning chunk. Cumulative counters cannot say how a session's speed *varied*: a session alternating 5 tok/s and 200 tok/s has the same average as one running at 100 throughout. Per-generation rows also make the text/reasoning split exact instead of apportioned across a whole turn.

Each generation is written as a `kind: "usage_generation"` transcript record. A row identical to the one already written for that id is skipped, so a reader polling its journal every few seconds adds nothing; a generation that changes (reported open mid-stream, then closed with its final boundaries and tokens) appends its new row, and `readUsageGenerations` keeps the last row per id. It reads a session's rows back from its transcript. `generationSpeedStats` turns them into the distribution — a median and a nearest-rank p90 per rate, never an interpolated figure no generation actually ran at — exposed as `SessionSpeed.perGeneration`; a rate no generation measured is omitted, never 0.

The surfaces that fill `perGeneration` (`session_usage`, its REST twin, the window rollup) follow with the first adapter that reports generations; until then the field is absent everywhere, which is also how a session that records no generations reads.
