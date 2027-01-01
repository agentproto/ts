---
"@agentproto/voice": patch
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Add owner-side voice provider setup. The voice registry reads a persistent local credential store with environment-variable transition fallback, the daemon exposes diagnostic voice provider status, and the CLI adds `agentproto voice setup`, `list`, `status`, and `prefs` for masked credential entry with bounded access verification. Failed rotations keep the existing valid profile, and secrets are never passed as command arguments or returned by tools.
