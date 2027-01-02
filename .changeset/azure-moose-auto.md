---
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

Say what a refused revoke leaves, and what reactivation would bring back

`speakCard()` no longer announces a removal that decides nothing: when another
line still gives the person the agent, it refuses and names that line and its
right, with the command that removes it and the advice to run the revoke again.

When no account of the person holds — all suspended, or the person disabled —
the removal goes through and carries a note naming the line that would give the
agent back once they are active, since the decision cannot answer yes for an
account that is not. `agentproto access speak revoke` prints that note before
asking for the yes.
