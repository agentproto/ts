---
"@agentproto/adapter-claude-code": patch
"@agentproto/adapter-mastracode": patch
"@agentproto/adapter-codex": patch
---

Adapter `version_check` probes now fall back to the system npm prefix (`/usr`) when the package is not found in the user's default global prefix, so a globally installed harness is still found when the sandbox image gives the unprivileged user a different writable npm prefix.
