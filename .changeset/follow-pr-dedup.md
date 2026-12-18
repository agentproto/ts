---
"@agentproto/runtime": patch
---

session_follow no longer re-delivers the same pr-opened / pr-merged event: deliveries are de-duplicated durably per (follower, session, PR, type) and survive a daemon restart, and a PR already watched by an active sentinel of the same follower is not also reported by the follow.
