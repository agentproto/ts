---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

`agentproto config set|unset|edit`, `tool-modes set`, `devices share-inference|spawn-allow`, `acp add|rm`, `mcp mount-default`, `adapters add|rm`, `install` and `auth provider set` (the adapter helpers), the settings import, the `config_set` and `tool_modes_set` tools and the approval routing write now refuse to start from a `config.json` that exists but cannot be read (cut file, invalid JSON, a JSON array or any non-object): they say so, without printing the file's content, and change nothing. They used to start from `{}` and replace the whole file, silently dropping every other setting. An absent file is still created. The adapter helpers now write through the runtime's atomic writer, so a `config.json` that was 0600 stays 0600 instead of becoming 0644. `mcp mount-default` reads the file before it creates its bundle. The VS Code extension's knob editor does the same strict read and an atomic 0600 write.
