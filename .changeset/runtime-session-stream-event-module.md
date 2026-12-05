---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the `AgentStreamEvent` type and its pure stream-event helpers out of `sessions.ts` into `session-stream-event.ts` (re-exported from `sessions.ts`).
