---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the inbound push ingress handlers (`journaledInbound`, `handleNativeInbound`, `handleProviderInbound`) out of `http-server.ts` into `http-inbound.ts`, and the request-body readers (`readJsonBody`, `readBoundedJson`, `readRawBody`) into `http-request-body.ts`.
