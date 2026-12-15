---
"@agentproto/auth": minor
"@agentproto/cli": patch
---

Add a Linux secret store: libsecret via `secret-tool` when a Secret Service is reachable, with a 0600 file fallback under `~/.agentproto/keychain-file/` for headless hosts (plus a one-time notice). `activeSecretBackend()` reports the resolved backend and `agentproto doctor` surfaces it in preflight.
