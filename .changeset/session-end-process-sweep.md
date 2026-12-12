---
"@agentproto/runtime": patch
---

Ending a session now stops every process it left running. On a stop, an idle or guard reap, a
steward close, a crash and the daemon shutdown, the registry finds the session's leftover processes
(the still-live subtree of a command or PTY child, and anything its shell had already detached and
init adopted, recognised by the inherited `AGENTPROTO_SESSION_ID` marker and a start before the end),
sends SIGTERM, waits a bounded grace and SIGKILLs the survivors, and logs what it stopped. Before,
detached dev servers and build helpers outlived their session as orphans, often ignoring SIGTERM.
