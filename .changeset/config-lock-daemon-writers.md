---
"@agentproto/runtime": patch
---

The daemon's other writers that could give back an access that was withdrawn now take the configuration lock too: the `tool_modes_set` tool (new error code `write_failed`), the approval routing write (HTTP 503 `write_failed` when the lock is not had) and the rules-change write. Each writes only over the bytes it read.
