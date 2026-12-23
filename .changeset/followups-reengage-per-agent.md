---
"@agentproto/runtime": minor
"@agentproto/skill-pack-agentproto": patch
---

Follow-ups: the delay before an agent is told about its silent waits, and what the notice asks it to do, can be set per agent. New optional `followups.represent.reengageByAgent` (`{ "<agent label>": { after?, note? } }`, `after: false` turns it off for that agent) and `followups.represent.reengageNote`. Two rules stay in every notice: silence is not an agreement, and one message per subject with no second attempt.

Also fixed for that notice: a wait whose agent cannot be started is flagged `orphaned`, a notice sent late says so, and its failed attempts no longer count against the notice of a later expiry.
