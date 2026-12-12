---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Cron one-shots no longer jump a year, declared routines whose job vanished are re-registered and reported, and orphans get a safe operator-only stop path.

- A persisted ONE-SHOT job whose `nextRunAt` already passed is no longer "advanced" to the next cron occurrence — for a yearly date (`0 10 24 12 *`) that meant the same date a year later, so the reminder silently never fired. `planMissedFire` keeps a recent miss due (it fires once on the first tick) and retires an old or opted-out one as `missed one-shot scheduled for …`, never re-arming it.
- The routine reconcile records the ids that had a live cron job in `~/.agentproto/routine-jobs.json`; when a declared routine's job is missing on the next pass (a lost job file, a manual delete, a restart that dropped it) it is re-registered and reported in `reRegistered`, the daemon emits a `heartbeat-error` alert, and a periodic (5 min) reconcile keeps it from staying offline. Previously only boot reconciled, silently.
- `agentproto host reap-orphans` (and `POST /host/orphans/reap`) is the operator-only, whitelist-based way to stop agentproto-owned orphans (ppid 1, a gone session's adapter-config dir / worktree in argv or an `AGENTPROTO_SESSION_ID` marker in env) that `host stop-process` refuses as `not-in-session`. A dry run lists the plan; `--apply` requires a reason and the exact root pids, which are re-checked against a FRESH attribution before any signal (a process since claimed by a live session is refused). SIGTERM then SIGKILL after the grace, every attempt logged.
