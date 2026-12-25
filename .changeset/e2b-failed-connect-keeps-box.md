---
"@agentproto/sandbox-e2b": patch
"@agentproto/sandbox": patch
"@agentproto/runtime": patch
---

A failed `connect()` to an existing e2b box no longer destroys it. The box is kept, and the error names it and says it still exists: a box the connect woke up is paused again, a box that was already running is left running until its lifetime ends. Only a failed `boot()` destroys the box it just created.

Providers can now implement `pause(sandboxId)`, a control-plane pause that needs no healthy daemon. The sandbox gc uses it when a dead session's box must be paused, so a box with a broken daemon is not woken again on every pass.
