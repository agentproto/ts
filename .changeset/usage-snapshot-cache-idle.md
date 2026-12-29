---
"@agentproto/runtime": patch
---

Release the in-memory usage snapshot cache after 30 seconds without a read; the persisted cache file is kept and reloaded on the next read.
