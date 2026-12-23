---
"@agentproto/runtime": minor
"@agentproto/skill-pack-agentproto": minor
---

Follow-ups: a wait nobody answers goes back to its owner instead of being shown again. New optional `followups.represent.reengageAfter` (for example `"P2D"`): past that delay the daemon stops presenting the card and sends the owning agent one notice for all its silent waits, in active hours and within `maxPerDay`. Off by default.

Also fixed: an agent can close (`withdrawn`, with a reason) a wait whose approval expired unanswered; a card snoozed past its expiry wakes its owner at the date the human chose; the commitment opened by a yes closes `kept` when the approval is consumed; due notices say how to close each entry.
