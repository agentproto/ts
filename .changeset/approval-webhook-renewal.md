---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Keep existing Telegram approval webhooks working during upgrades and renew their secrets in the background after verifying that their public address reaches the daemon.
