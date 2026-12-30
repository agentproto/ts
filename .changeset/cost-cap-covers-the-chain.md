---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`maxCostUsd` now covers the whole chain of a session: a fresh continuation (context limit, handoff) keeps the cap with what was already spent, instead of starting the count again from zero. When the cap stops a session, its parent always gets a message with the total spent and how to raise the cap. `session_restart`, `POST /sessions/:id/restart` and `agentproto sessions restart --max-cost-usd` take a new ceiling for the total and resume the conversation. Only a restart or fresh continuation asked for by the operator or the parent grants a spent cap again: a daemon restart, a schedule, a follow, a restart after a crash or a prompt keeps the spend already made.
