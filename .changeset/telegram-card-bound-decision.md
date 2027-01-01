---
"@agentproto/reach-telegram": patch
---

Bind Telegram approval callbacks to the current native card: the bridge now requires an active card token and the matching native message id, rejects replaced or foreign-message callbacks, and only applies options the card actually offered. A transient decision error on a still-pending request leaves the current card answerable.
