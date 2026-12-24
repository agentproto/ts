---
"@agentproto/runtime": minor
---

The answer to an approval request is now delivered durably and counted: the daemon writes the delivery to disk before sending it, replays an unfinished one after a restart (only for requests opened with a resume contract, never an older record), and records `resumption` on the request as `decided`, `delivered` or `resumed`. A conversation that cannot be reached ends as a manual resumption with a reason. A blocking `approval_wait` that returns the answer replaces the wake message, and the start-up replay revives one conversation at a time. A revival that comes back without its conversation, found before or after the launch, is never retried and ends as a manual resumption; an expired or cancelled request that cannot be reached ends as skipped. The request record gains `resume` and `resumption`.
