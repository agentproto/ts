---
"@agentproto/runtime": patch
---

The workflow runner gains `flushAppLedgers()`: `flush()`, then a wait for every resident run's app-ledger append queue. A run's terminal status is persisted before its last ledger append lands (by design, so `flush()` is never held by a slow ledger), so a caller that removes an app's `data/state` dir right after a run ends could race that append's `mkdir`/`open` (the intermittent `ENOTEMPTY` of the `app-boundary-workflow` test). Such a caller now awaits `flushAppLedgers()`. The drain is also registered for the post-restart approval append, and is cleared when a run's execution ends, even on an early throw.
