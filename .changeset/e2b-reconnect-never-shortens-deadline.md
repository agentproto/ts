---
"@agentproto/sandbox-e2b": patch
---

`connect()` no longer shortens a running e2b box's deadline: it reads the box's `endAt` before connecting and only calls `sandbox.setTimeout` when the reconnect lifetime extends that deadline. Paused boxes, unreadable deadlines and boxes without an external extension keep the existing behavior.
