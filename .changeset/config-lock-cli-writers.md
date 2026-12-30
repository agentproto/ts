---
"@agentproto/cli": patch
---

The CLI writers of `config.json` that were left out take the configuration lock too, and write only over the bytes they read: `acp add|rm`, `devices share-inference|allow-spawn`, `tool-modes set|unset`, `mcp mount-default`, `settings import` (its config keys), the adapter helpers (`adapters`, `install`, `auth provider set`) and `config edit` (the file it creates before opening the editor). A writer that cannot get the lock within a few seconds says so and writes nothing.
