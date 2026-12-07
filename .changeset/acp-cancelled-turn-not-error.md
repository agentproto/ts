---
"@agentproto/acp": patch
---

A turn the host cancelled now ends `cancelled` even when the agent answers its own abort by failing the `session/prompt` request (or with a `refusal` stop reason) instead of `stopReason: "cancelled"`. Fixes opencode interrupted turns ending `error`.
