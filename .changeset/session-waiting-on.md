---
"@agentproto/runtime": minor
---

Session rows now carry `waitingOn`: what an idle session is passively waiting on (a followed session, a watched pull request, a scheduled prompt, an approval it requested, a live background task, a busy sub-agent, a scheduled restart, and the supervisors waiting on it). Stamped at read time, never persisted, ordered deterministically and capped at 8 entries with a `waitingOnMore` count. `waitStateChangedAt` marks the last read that saw `waitingOn`, `childrenBusy` or `watchers` change, and `GET /sessions?since=` now re-includes those rows. The status classifier ignores `supervisor` entries, so a supervised idle session still reads parked. Session summaries now also carry `watcherDetails` (omitted when nobody is waiting).
