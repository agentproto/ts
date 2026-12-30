---
"@agentproto/runtime": patch
---

Usage rollups that arrive together on a cold cache read the usage journal once. Each used to parse and hold its own copy of every record, so a handful of simultaneous rollups on a large journal could fill the daemon's heap.
