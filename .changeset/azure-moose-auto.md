---
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

Say what a refused revoke leaves, and what would bring the agent back

`speakCard()` no longer announces a removal that decides nothing: when another
line still gives the person the agent, it refuses and names that line and its
right, with the command that removes it and the advice to run the revoke again.

When the removal goes through but something would later give the agent back on
its own — a suspended account, a disabled person, or a deny that ends — the act
carries a note naming every such line, and a revoke with nothing to take away
says the same instead of "no line gives it this agent". `agentproto access speak
revoke` prints that note before asking for the yes.
