---
"@agentproto/runtime": patch
---

Clean up routine crons per owner and serialize reconciles. An app routine file that is listed but unreadable now keeps its cron, and an error reading the app list or the workspace routines folder becomes a `result.errors` entry instead of rejecting `reconcile()`. `routine-jobs.json` gains an `owners` map; an older daemon ignores it and the new code re-attaches owners.
