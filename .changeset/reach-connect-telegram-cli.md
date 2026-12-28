---
"@agentproto/reach": minor
"@agentproto/reach-telegram": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add the local REACH connect workflow and `agentproto reach connect|status|test`: the `connect/v1` descriptor contract in `@agentproto/reach`, the Telegram descriptor (getMe and getWebhookInfo check, polling with persisted cursor, private-chat pairing code, test card and callback acknowledgement), the runtime orchestrator and `/reach` loopback routes (secret stored in the existing auth token store, metadata in `~/.agentproto/reach/connections.json`, one poller per bot, restart-safe status and test results), and the CLI verb with the masked credential prompt.
