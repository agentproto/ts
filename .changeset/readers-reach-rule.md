---
"@agentproto/runtime": patch
---

The readers of stored session events, of a session's waiting list and of the follow-up ledger now apply the same reach rule as the other app doors. While an app is served on its own origin, `session_events_poll` leaves out the events that belong to that app for a caller that may not reach it, and a request of that app is listed by its id instead of its title. With no app served on its own origin, nothing changes.
