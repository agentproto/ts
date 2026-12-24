---
"@agentproto/runtime": minor
---

A written `deny` or `ask` on a command now also plays on the command a part of the line really runs, not only on the text as written. An `allow` recognises nothing more than it did. When the line cannot be read with certainty, or goes past the bounds (length, nesting, number of readings), what a `deny` finds there is a question for a person, never a refusal; with no rule concerned, nothing changes. Everyday commands that only mention a name (in quotes, in a comment, in a commit message, in the text of a here-document) keep the answer they had. An `allow` written on the full form (`sudo x`) does not cover an `ask` or a `deny` that concerns the command read (`x`).

`permissions_explain` (`policy.reading`) names the command that was read, what was set aside to get to it, and whether the reading was doubtful. The request a rule opens says it too, as one of the daemon's own lines ("Read as") on its card and in a line added to the session; what the request binds is unchanged. The native lines handed to a harness are unchanged: under another writing of a command, a native line only applies if the harness asks the question.

Limits: what a line passes on a pipe to a shell (`… | bash`) is not read. A rule on a command is not a barrier against a program set on getting around it (a script, an alias, a binary of its own). Isolation is the sandbox. A command line past 16 384 characters, or with more than 512 distinct readings, or whose readings produce more than 131 072 characters in all, is read leniently and as doubtful.
