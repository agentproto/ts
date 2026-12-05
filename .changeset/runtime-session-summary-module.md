---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move `SessionSummary`, `toSessionSummary`, `isShellOnlyRow` and `stampHarness` out of `sessions.ts` into `session-summary.ts`. The public names stay re-exported from `sessions.ts`.
