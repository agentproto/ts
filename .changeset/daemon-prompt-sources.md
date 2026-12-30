---
"@agentproto/runtime": patch
---

Every prompt the daemon sends by itself (nudge, judge, conversation turn, review follow-up, routed inbound message) names its source. A prompt that names none is of unknown origin unless the request behind it proves the human. A session whose policy reserves compaction to the operator is decided on the call's proof: a proven operator request and the daemon's own compaction keep it, while a compaction prompt from a session (or a job it created) or from an unverified/anonymous caller is refused on every entry point. On a session that reserves compaction, only a proven human (or the operator's own job) answers a parked structured question; elsewhere an unproven caller keeps the previous rule, while a session or its job never answers. A refused answer or compaction prompt answers HTTP 403 with one clear sentence, and the option word never becomes an ordinary prompt.
