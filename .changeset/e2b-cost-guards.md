---
"@agentproto/sandbox-e2b": patch
---

e2b provider cost guards: `lifecycle.onTimeout` now defaults to `"pause"`, so a forgotten box keeps its state instead of being wiped (an explicit `config.onTimeout` still overrides it). A resumed box's re-armed lifetime on `connect()` is now tunable per sandbox through `config.connectTimeoutMs`, defaulting to `timeoutMs` and then the existing 45-minute default, so a caller can give reconnects a shorter runway without shortening a fresh boot.
