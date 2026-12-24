---
"@agentproto/runtime": minor
---

A written `deny` or `ask` on a command now also plays on the command a part of the line really runs, not only on the text as written. An `allow` recognises nothing more than it did. When the line cannot be read with certainty, or goes past the bounds (length, nesting, number of readings), what a `deny` finds there is a question for a person, never a refusal; with no rule concerned, nothing changes. Everyday commands that only mention a name keep the answer they had.

`permissions_explain` (`policy.reading`) names the command that was read, what was set aside to get to it, and whether the reading was doubtful.

Limit: a rule on a command is not a barrier against a program set on getting around it (a script, an alias, a binary of its own). Isolation is the sandbox. A command line past 16 384 characters, or with more than 512 distinct readings, is read leniently and as doubtful.
