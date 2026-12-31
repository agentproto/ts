---
"@agentproto/runtime": patch
---

`agent_start` no longer answers a deduplicated spawn with a session that has since died, and no longer replaces a live same-label session silently. A dedupe hit now re-checks its target against the registry at the moment of returning and spawns a fresh session when that target is killed, exited or reaped. A spawn that lands while a live session already carries the same label now carries a `superseded` warning naming that session's id; a holder mid-turn is never stopped, and only a holder still starting hands its label over, when the spawn owns the label (`exclusiveLabel`).
