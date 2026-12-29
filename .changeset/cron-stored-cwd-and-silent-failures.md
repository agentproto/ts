---
"@agentproto/runtime": patch
---

A command cron job saved with a working folder outside the workspace keeps running after the daemon is updated (only a new or changed folder is refused), and the daemon logs a warning at start for each such job. Editing such a job without touching its command (pause, rename, new schedule) no longer fails. A failed `onFailure` command job now tells its `notifyTo`, owner or creator session, and when there is nobody to tell, the failure is sent to the global notify URL instead of being lost.
