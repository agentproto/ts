---
"@agentproto/runtime": patch
---

A session's message, prompt or `deliverWithin` (`auto` / `steer`) no longer injects into or interrupts a turn a human opened: it stays queued and runs in its own turn afterwards. A human follow-up still steers in, an explicit allowed `interrupt` still cancels the turn, and a turn opened by an agent keeps steering as before.
