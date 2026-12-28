---
"@agentproto/cli": minor
---

`usage import` says when it could not prove the journal complete, and exits 1.

The command used to exit 1 only on a failed append, so a pass that could not journal the whole store — an unreadable transcript, a sessions directory it could not list, a snapshot the journal cannot represent — printed `0 failed, 0 invalid` and returned 0, leaving the completeness marker retracted with no hint why rollups kept reading transcripts. It now names the counts (`N transcript source(s) unreadable, N snapshot(s) the journal cannot represent`) and returns 1 for those cases too; `--json` carries the same two counters in the result.
