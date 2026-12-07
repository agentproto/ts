---
"@agentproto/acp": patch
---

A prompt the host cancelled that the agent never answers no longer leaves the turn open forever: after a grace period (`cancelGraceMs`, default 10 s, `0` disables) the ACP client ends the turn `cancelled` itself and frees the session, ignoring a late answer. This is what kept an interrupted opencode session "busy" until the daemon's 60 s settle timeout.
