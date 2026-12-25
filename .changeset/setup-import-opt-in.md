---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`agentproto setup` no longer selects the logins it finds in advance: a login is imported only if you pick it, and `--yes` imports none. On macOS, credential discovery asks the Keychain whether the Claude Code login exists without reading its value. The `keychainLookup` option of `discoverCredentials` becomes `keychainHas`, which returns a boolean.
