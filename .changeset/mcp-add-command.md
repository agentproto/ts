---
"@agentproto/cli": minor
"@agentproto/runtime": patch
---

`agentproto mcp add <name> -- <command> <args…>` (or `--url <address>`) imports an MCP server without a `.mcp.json` or a registered workspace. It shows the exact command and package version, warns when an `npx` package is not pinned, starts the server and lists its tools, and saves nothing if it does not start. `--env` and `--header` values go to the OS keychain, and a secret found in the server arguments or the URL is refused. `agentproto mcp list` and `agentproto mcp remove <name>` complete the set.

Writes to the imports file now take the system lock of the configuration writers, so the CLI and the daemon cannot overwrite each other's imports.
