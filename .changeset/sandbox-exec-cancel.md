---
"@agentproto/runtime": patch
"@agentproto/sandbox-e2b": patch
---

Cancelling a `sandbox_exec` call (or disconnecting from it, over MCP or `POST /sandboxes/exec`) now destroys the ephemeral box that call booted. The box used to keep running at the provider until the command ended. A box named by `sandboxId` is never destroyed by a cancel.

The e2b provider now honours the boot `signal`: a boot cancelled midway kills its box at once instead of finishing the boot first.
