---
"@agentproto/runtime": patch
"@agentproto/sandbox-e2b": patch
---

Record a booted, origin-linked ledger row when failed-boot cleanup cannot stop a non-retained box, so sandbox GC can see and reap it instead of leaving a forgotten box. Preserve a running E2B box's original endAt when `sandbox protect` removes its paused expiry, since E2B's paused-retention update resets the active timeout.
