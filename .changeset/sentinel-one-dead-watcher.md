---
"@agentproto/sentinel": patch
"@agentproto/runtime": patch
---

One watcher that cannot be delivered to no longer freezes every other watch on the same repository. The shared GitHub snapshot now moves on after it is handed out; the events of a watcher whose delivery failed are parked in the journal (retried by the replay each tick, delivered once when the target is reachable again) instead of holding the repository's cursor forever, and the failure shows in the watcher's `lastError` until they are delivered. A `sendMessage` to a session id the registry does not hold now throws a typed `SessionUnknownError`, which the sentinel treats as a dead target (parked, watch marked orphaned) rather than a transient failure.
