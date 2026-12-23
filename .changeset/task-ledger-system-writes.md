---
"@agentproto/runtime": minor
---

The task ledger gains in-process system writes (`applySystem`, `applySystemBatch`) that close a pending task only with evidence and re-check rev and preconditions at write time, a new `evidence` verification kind, a top-level `closedReason`, derived `readiness`, task `hold`, `idempotencyKey` and `expiresAt` on `task_create`, `releasedAt` next to `releasedReason`, and `actor`/`actorId` plus `unblocked`/`flagged`/`bulk` changes on `task:changed`. System writes are not exposed as a tool or route.
