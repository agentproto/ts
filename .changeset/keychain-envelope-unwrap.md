---
"@agentproto/auth": patch
---

Unwrap keychain credential envelopes even when the stored kind label is not in the historical set (e.g. `api-key`), so profile-backed spawns receive the secret value instead of the raw JSON envelope.
