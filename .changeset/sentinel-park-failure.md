---
"@agentproto/sentinel": patch
"@agentproto/runtime": patch
---

A parked event is now booked as handled only when the journal write succeeded, on every parking path (dead target, retired or superseded session, vanished row, closed subject), not only on a feed delivery failure: a failed write leaves the event unseen so it is offered again, and on a shared feed it reaches the bounded cursor hold. The "parked for replay" error on a watch also clears when the watch is removed, expired or retargeted away, the journal is read once per pass, and `SessionUnknownError` is exported from the runtime package root.
