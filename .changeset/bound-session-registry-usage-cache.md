---
"@agentproto/runtime": patch
---

Bound two daemon heap structures that grew with session history. Finished sessions that a fresh boot would leave out of the hot registry (past the newest 200 per bucket and outside any live lineage) now move to the descriptor-only history tier after 15 minutes, once nothing in memory depends on them; they stay readable and a prompt restores them. The incremental usage-snapshot cache is now an LRU capped at 10 000 transcripts (persisted entries load newest first under the same cap), and the cost-budget gate reads only the transcripts appended to inside its window.
