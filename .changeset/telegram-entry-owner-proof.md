---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

For a bot that answers approvals, creating, changing or deleting its Telegram inbound entry and `telegram_bot_set_webhook` take the operator proof or a paired device by default, and the approval bridge takes a button press only from an entry set with it. An existing entry is taken over with `agentproto approvals secure-webhook`. The bot token protection now also applies when only `approvals.permissionTelegramUserIds` names who answers. Changing `ingress.publicUrl` now takes the operator proof.
