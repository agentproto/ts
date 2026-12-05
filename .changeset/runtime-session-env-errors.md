---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the session env/header/meta constants (`SESSION_ID_ENV`, `WORKSPACE_SLUG_ENV`, `CALLER_SESSION_ID_HEADER`, …) out of `sessions.ts` into `session-env.ts`, and the session kind/status/phase types with `SessionNotAliveError`, `SessionRetiredError` and `retiredErrorWire` into `session-errors.ts`. All names stay re-exported from `sessions.ts`.
