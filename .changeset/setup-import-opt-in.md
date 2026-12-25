---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

`agentproto setup` no longer selects the logins it finds in advance: a login is imported only if you pick it, and `--yes` imports none. On macOS, credential discovery asks the Keychain whether the Claude Code login exists without reading its value, and names the login file as well when both exist. `discoverCredentials` accepts `keychainHas`, which returns a boolean and takes priority; `keychainLookup` still works and is deprecated.
