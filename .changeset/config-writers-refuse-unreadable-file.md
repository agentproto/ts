---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

`agentproto config set|unset|edit`, `tool-modes set`, `devices share-inference|spawn-allow`, the settings import, the `config_set` and `tool_modes_set` tools and the approval routing write now refuse to start from a `config.json` that exists but cannot be read (cut file, invalid JSON, not an object): they say so and change nothing. They used to start from `{}` and replace the whole file, silently dropping every other setting. An absent file is still created.
