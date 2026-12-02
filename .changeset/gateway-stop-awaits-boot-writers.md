---
"@agentproto/runtime": patch
---

`gateway.stop()` now waits for the background work the gateway starts at boot instead of leaving it running: the runtime metadata write (`<workspace>/.agentproto/runtime.json` and the central daemon registry entry) is awaited, and the egress reconciler's stop aborts a `gh api rate_limit` call still in flight and resolves once that child has exited. Before, a fast boot then stop could have that write land after the stop (recreating a registry entry a caller had just removed), and the `gh` child kept writing its own state files under `$HOME`. `startGhReconciler()` now returns an async stop function, and `reconcileGhRateLimit` takes an optional `AbortSignal`.
