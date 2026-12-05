---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the HTTP spawn-body mapping (`buildSpawnSessionHttpArgs`, its per-field parsers and the spawn-failure status table) out of `http-server.ts` into `http-spawn-args.ts`, and the JSON record guards into `http-json-guards.ts` (`buildSpawnSessionHttpArgs` stays re-exported from `http-server.ts`).
