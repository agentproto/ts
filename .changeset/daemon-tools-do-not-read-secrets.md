---
"@agentproto/runtime": minor
"@agentproto/mcp-server": minor
---

The daemon's tools no longer read or copy the secrets of the agentproto home (credentials, keys, tokens, `config.json`, sessions' harness folders), and more of its records are closed to writing. A symbolic link leading to one is refused too. `createMcpServer` takes an `assertReadable` option for the `load_*`, `list_*` and `resolve_*` verbs. `docs/reference/protected-files.md` lists the files and what stops working.
