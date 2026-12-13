---
"@agentproto/sentinel": patch
"@agentproto/runtime": patch
---

A sentinel whose target session is dead no longer retries its parked events on every tick: one attempt, then it waits until the session comes back. Session follows on explicit session ids are now closed by a periodic sweep once every followed session has ended (not only when an exit event is seen live), and an identical follow (same follower, same selector) updates the existing one instead of creating a duplicate.
