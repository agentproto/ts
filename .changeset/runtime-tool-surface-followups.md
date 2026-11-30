---
"@agentproto/runtime": patch
---

`bootToolSurface()` is documented as build-script and isolated-test-process only (it swaps process-wide HOME), a missing MCP SDK `_registeredTools` map now fails `validate()` with an explicit "MCP SDK internals changed" error, and the new `diffToolNames()` lets the build compare booted tools with `DAEMON_TOOL_NAMES` (any missing or extra name fails the build).
