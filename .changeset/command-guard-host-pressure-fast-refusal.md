---
"@agentproto/runtime": patch
---

Command guard: refuse a heavy command after a short bounded wait (20 s by default, `host-wait` file or `AGENTPROTO_COMMAND_GUARD_HOST_WAIT`, 0 = at once) when the host is saturated, instead of waiting the full max wait (480 s) on a pressure marker that cannot clear in that window. Slot queues keep the long wait. The refusal now names the host-guard reasons, swap/RAM figures and top memory consumers, and points at `AGENTPROTO_COMMAND_GUARD_ALLOW=<reason>`.
