---
"@agentproto/runtime": minor
---

Cron jobs of kind `tool` or `command` accept `retry: {attempts, delayMs}`: a failed action is re-run in the same run, and the run is recorded once with the last attempt's outcome.

`notify: "onFailure"` now also applies to `tool` jobs: a failed run (after its last retry) sends an fyi notice to the job's owner or creator session, like the auto-pause notice.
