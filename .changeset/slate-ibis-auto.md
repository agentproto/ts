---
"@agentproto/cli": minor
"@agentproto/runtime": minor
---

Add a person, and answer whether they may speak to an agent

`@agentproto/runtime/access` gains `speak()`: for one person, one agent and the
account a channel proved, it answers yes or no through the same decision the host
enforces, on `agent.message.send` and on `host/agents/<agent>`, and it says apart
when the records cannot be read at all.

`agentproto access person add` creates a person held by one channel account,
`access speak grant|revoke` gives or takes the right away once the operator has
typed yes on the act itself, and `access ask` prints the answer for one person
and one agent.
