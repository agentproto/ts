---
"@agentproto/runtime": minor
---

The usage journal gains an opt-in durability knob, `usage.journal.fsync` (config key, restart-applied, default `false`). When true, every append opens the day file, writes the record and calls `fsync` before returning, so a record survives a machine crash and not only a process kill; the default keeps the synchronous `O_APPEND` write without the disk flush.
