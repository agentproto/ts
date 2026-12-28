---
"@agentproto/runtime": minor
---

Extend the read-only capability catalogue with routines and cron jobs (`blocks.schedules`), their links to each other and to workflow definitions, declared unwired workflow triggers, workflow recent runs/last error, and workflow pause derived from attached triggers. Adds read-only `RoutineRegistrar.inspect()` (no reconcile, effective state including app `routineState`).
