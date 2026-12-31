---
"@agentproto/runtime": patch
---

`agent_start` no longer answers a deduplicated spawn with a session that has since died, and no longer replaces a live same-label session silently. A dedupe hit re-checks its target against the registry at the moment of returning and spawns a fresh session when that target is killed, exited or reaped; two concurrent retries on a dead target still yield one session, not two. A spawn that lands while a live session carries the same label now carries a `superseded` warning naming it. The label itself only moves to the new session when the spawn owns the label exclusively (`exclusiveLabel`) and the holder has not taken a turn yet or is idle between turns; a holder in the middle of a turn is never stopped and keeps its label, and the warning says so.
