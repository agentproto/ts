---
"@agentproto/runtime": minor
"@agentproto/cli": minor
"@agentproto/connector": minor
---

Open MCP library: `agentproto mcp search <words>` looks in the official MCP registry (exported as `@agentproto/runtime/mcp-library`), ranks the results, and tests the best ones from this machine before showing them, to public addresses only, with no registration, no token and never the search words. `agentproto mcp add --read-only` allows only the actions the server declares read-only at that moment, and refuses a server that lists an action named with a pattern character. `agentproto mcp add` now needs an interactive terminal, with or without `--read-only`. `public-fetch` can now POST. `ExternalConnectorMcp` gains an optional `transport` ("http" or "sse"). The check also refuses a process started by the daemon, even on a terminal, because that is not a person; `mcp add-local`, `mcp login --url` when it would create an import, `mcp login --allow-tool` (which now names the actions it adds), `mcp mount-default`, and `settings import` of a bundle that adds an MCP server or sets what sessions run or mount or who approves (capability bundles, the browser import, `daemonMount`, `acpAgents`, `approvals`, `sudo`) follow the same rule. The `settings import` plan now names each address, program and key it adds.
