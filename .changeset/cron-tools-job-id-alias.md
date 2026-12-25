---
"@agentproto/runtime": patch
---

`cron_get`, `cron_update`, `cron_run`, `cron_runs` and `cron_delete` accept `id`, the field a `cron_list` row carries, as an alias of `jobId`; a missing id or two different ids is refused with a clear message. `cron_run` no longer outlasts the client's timeout on a long run: after 45 s it answers `running: true` with a hint to read the outcome with `cron_runs`, and the run goes on.
