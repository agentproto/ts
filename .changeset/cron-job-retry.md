---
"@agentproto/runtime": minor
---

Cron jobs of kind `tool` or `command` accept `retry: {attempts, delayMs}`: a failed action is re-run in the same run, and the run is recorded once with the last attempt's outcome.
