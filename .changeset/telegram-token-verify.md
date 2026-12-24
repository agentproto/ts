---
"@agentproto/runtime": minor
---

`telegram_bot_token_status` accepts `verify: true`: it asks Telegram (`getMe`) whether the stored bot token is accepted and returns `verified` with the bot's `id`, `username` and `name`, or `verified: false` with a `reason` (`token_rejected`, `telegram_error`, `timeout`, `network_error`, `telegram_token_not_configured`). The call is bounded by a timeout, a missing token makes no network call, and the token never appears in the result or in error text. Without `verify` the response is unchanged.
