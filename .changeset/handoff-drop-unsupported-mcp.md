---
"@agentproto/harness": minor
"@agentproto/adapter-codex": patch
"@agentproto/runtime": patch
"@agentproto/cli": minor
---

Handoff drops MCP servers the target harness cannot carry.

- Declare supported MCP transports in harness capabilities (`mcpTransports`); `codex` declares `stdio` and `http` (no `sse`).
- Before handoff, filter mounted and carried native MCP servers whose transport the target harness does not support, list them as warnings, and refuse only when `strictMcp` is requested.
- Expose `--strict-mcp` on `agentproto sessions handoff`.
