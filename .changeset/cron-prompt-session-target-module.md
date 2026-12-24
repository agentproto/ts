---
"@agentproto/runtime": patch
---

Move the `prompt-session` cron target resolution (session id, `agent:<label>`, the `agent` label, the restart path for a dead target) out of `cron-scheduler.ts` into its own module, `cron/prompt-session-target.ts`. No behaviour change.
