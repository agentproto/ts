---
"@agentproto/acp": patch
"@agentproto/runtime": patch
---

Fix ACP usage accounting: subtract cached prompt tokens from `input_tokens` so cached reads are not counted twice, normalize prompt-response usage as per-turn deltas or cumulative session totals (prevents multi-turn cumulative overcounting), and classify subscription-billed agent sessions as `billing: "subscription"` with `paidCostUsd: 0` while keeping API-price `costUsd`.
