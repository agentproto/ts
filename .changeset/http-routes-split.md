---
"@agentproto/runtime": patch
---

Move the top-level HTTP route handlers out of `http-server.ts` into one file per family under `http/routes/`. No route, status code or response shape changes.
