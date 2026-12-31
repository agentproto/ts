---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`agentproto mcp login` can connect to a service that requires your own OAuth client: `--client-file` (client id and secret from the downloaded JSON, secret kept only in the keychain and reused on reconnection), explicit scopes, `--auth-param` extra authorization parameters and `--allow-tool` allow-list set in the same locked write. `mcp remove` also deletes the stored client; `mcp logout` keeps it.
