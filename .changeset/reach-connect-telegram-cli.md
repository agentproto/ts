---
"@agentproto/reach": minor
"@agentproto/reach-telegram": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
"@agentproto/auth": minor
---

Add the local REACH connect workflow and `agentproto reach connect|status|test`: the `connect/v1` descriptor contract in `@agentproto/reach`, the Telegram descriptor (getMe and getWebhookInfo check, polling with persisted cursor, private-chat pairing code, test card with required message-id binding and callback acknowledgement), the runtime orchestrator and `/reach` loopback routes (explicit consent before generating a code on the Linux plaintext file fallback, exclusive store lock with stale-lock recovery, unreadable-index suspension, pending staging cleanup retried until confirmed, cursor and test result persisted before announcing, one poller per bot, restart-safe status and test results), and the CLI verb with the masked credential prompt and plaintext-storage question or dedicated flag. `@agentproto/auth` tightens the Linux file fallback write (0600 temp file renamed into place, 0700 directory) and refuses the macOS Keychain command-argument fallback on request.
