---
"@agentproto/runtime": patch
---

Fix automatic compaction context-window handling: fall back to the embedded model catalog when an adapter reports a missing or zero context size, prefer the catalog window for percentage scaling when an adapter size is smaller by a factor greater than 1.5 while keeping the adapter size as the hard cap, surface a one-time notice and status flag when a harness advertises no compact command, and avoid retrying or counting floor compaction as completed when compaction frees no tokens.
