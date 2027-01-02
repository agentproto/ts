---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`agentproto approvals propose <rules.json>` (and `POST /approvals/rules/request`) lets the operator open a proposal for the approval rules, a first set included. Opening writes nothing: the rules are sealed only by `agentproto approvals confirm <id>` or the owner's answer. The command is refused inside an agent session and without a terminal, and the terminal display now writes out more invisible characters.
