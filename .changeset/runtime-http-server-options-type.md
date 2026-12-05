---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the `RuntimeHttpServerOptions` interface out of `http-server.ts` into `http-server-options.ts`. It stays re-exported from `http-server.ts`.
