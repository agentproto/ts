---
"@agentproto/runtime": minor
---

Cron jobs of kind `tool` or `command` accept `retry: {attempts, delayMs}`: a failed action is re-run in the same run, and the run is recorded once with the last attempt's outcome.

`notify: "onFailure"` now also applies to `tool` jobs: a failed run (after its last retry) sends an fyi notice to the job's owner or creator session, like the auto-pause notice.

A job can name who is told with `notifyTo` (a session id, or `label:<label>` resolved at send time to the live session carrying that label); it applies to the failure notice and the auto-pause notice.
