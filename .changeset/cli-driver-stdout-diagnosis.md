---
"@agentproto/driver-cli": patch
---

A CLI provider call that fails without writing to stderr no longer reports
`exit code N` alone: the error message now carries the subprocess's stdout,
trimmed and capped at 600 characters, so a binary that prints its diagnosis
there (a usage line, a JSON error body) surfaces it. stderr keeps priority
when it says something. The package README also documents absent-input
handling, which was only spelled out in a code comment: an absent
`${input.X}` drops just its value and leaves a sibling flag literal behind,
and `optional()`, `flag()` and `default()` are the filters that omit the
flag too.
