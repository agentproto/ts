---
"@agentproto/runtime": minor
---

Approval rules accept `when` conditions in a list under a pattern (AIP-7). Facts are not computed yet, so
every condition is unknown: a conditional `allow` or `notify` does not apply, a conditional `ask` or `deny` asks.

A rule with an unknown fact, verdict or field, a malformed or misplaced `when`, or two unconditional entries in a
list is now rejected alone and reported instead of making the whole block unreadable.
Calls it names are asked at least, and it is refused at save time.

A call asked because its notice could not be written now says so on the card instead of naming the rule reason.
