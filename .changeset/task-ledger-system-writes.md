---
"@agentproto/runtime": minor
---

The task ledger gains in-process system writes (`applySystem`, `applySystemBatch`) that close a pending or in-progress task only with evidence and re-check rev and preconditions at write time, a new `evidence` verification kind, a top-level `closedReason`, derived `readiness`, task `hold`, `idempotencyKey` and `expiresAt` on `task_create`, `releasedAt` next to `releasedReason`, and `actor`/`actorId` plus `unblocked` (emitted when a prerequisite is done and a dependent becomes ready), `flagged` and `bulk` changes on `task:changed`. System writes are not exposed as a tool or route.
