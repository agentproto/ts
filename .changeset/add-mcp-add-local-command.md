---
"@agentproto/cli": minor
"@agentproto/runtime": patch
---

Add `agentproto mcp add-local <alias> --from <config> [--allow-tools ...]` to import a local loopback MCP config using a managed `host-file:<alias>` credential file. Expose `resolveImportConnection` via a runtime subpath export for package-boundary-safe tests.
