---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the `SessionDescriptor` interface out of `sessions.ts` into `session-descriptor.ts`. It stays re-exported from `sessions.ts`.
