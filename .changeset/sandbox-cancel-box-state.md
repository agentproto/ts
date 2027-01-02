---
"@agentproto/runtime": patch
---

A cancelled sandbox boot no longer records its box as `stopped` unless the
teardown is confirmed. The runtime removes a new box (pauses a reused one) and,
when that fails, keeps the row for `sandbox gc`. A failed stop or pause after a
failed boot no longer records `stopped` or `paused` either.
