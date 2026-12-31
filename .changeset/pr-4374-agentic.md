---
"@agentproto/runtime": patch
---

Deflake runtime tests: wait for the child exec before verifying legacy pid cmdline, and poll for checkpoint-namespace API calls instead of fixed flushes.
