---
"@agentproto/runtime": minor
---

Add a one-shot model completion to the daemon: the `model_complete` MCP tool and `POST /model/complete`. A caller names an API-key auth profile (or `slot:<name>`), a model and a prompt, and gets the text back with usage and latency, without starting an agent session. The call has a hard `timeoutMs`, reuses the account-slot resolution and the profile model allow-list, returns typed errors (`rate_limit`, `usage_limit`, `upstream_5xx`, `timeout`, `unsupported_for_oneshot` for subscription profiles) and marks the account in the health file on a rate or usage limit. Single leg only for now.
