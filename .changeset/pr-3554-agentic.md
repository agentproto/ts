---
"@agentproto/sandbox-e2b": patch
---

Disable E2B's default per-command timeout (`timeoutMs: 0`) for `config.setupCommands` so slow provision/install hooks aren't SIGKILLed mid-way at the 60s default.
