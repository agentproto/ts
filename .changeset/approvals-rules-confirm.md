---
"@agentproto/runtime": minor
"@agentproto/cli": minor
"@agentproto/skill-pack-agentproto": patch
---

A change to the approval rules can now be sent for confirmation from the approvals panel, and answered either on the phone (the owner's signed card, as before) or at the terminal with `agentproto approvals confirm <id>`. The panel's own host gets three exact POST calls (prepare a draft, send it, cancel what the same read grant sent) and a read of their state; none of them writes a rule. Sending opens one request of the kind a proposal opens, one from the panel at a time, with the notes the approval page shows first (what the real gate says before and after, and the effect of a first seal). The terminal answer is a channel of its own that only that kind of request carries and only a decision marked by the confirmation route can use: it needs the operator's own proof, no `Origin`, the hash the command displayed to approve, and a real keyboard. Every change that is sealed now keeps the block it replaces in a file of its own, and its audit line carries the difference and the request. A change that cannot keep that block is not made.
