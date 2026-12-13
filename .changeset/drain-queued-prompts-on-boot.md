---
"@agentproto/runtime": patch
---

Drain a resumed session's queued prompts at boot: prompts parked behind a turn that was running when the daemon stopped are now dispatched oldest-first once the session is resumed, instead of waiting for the next prompt of that session.
