---
"@agentproto/runtime": patch
---

Add `memory.captureRefusals` (off by default): when the owner refuses an approval and gives a reason, the daemon writes it to the memory store as a `feedback` proposal, in force only once committed.
