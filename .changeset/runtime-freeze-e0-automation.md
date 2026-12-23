---
"@agentproto/runtime": patch
---

Internal: extract the cron/routine/workflow wiring from `index.ts` into `workflows/subsystem.ts` and the HTTP automation route dispatch from `http-server.ts` into `http/routes/dispatch-automation.ts`. No behaviour change; the frozen line ceilings are lowered to the resulting file sizes.
