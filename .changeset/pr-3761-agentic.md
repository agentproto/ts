---
"@agentproto/runtime": patch
---

test(runtime): make approval_wait detach e2e settle/negative assertions wait on async file I/O instead of fixed flushes, reducing flakiness.
