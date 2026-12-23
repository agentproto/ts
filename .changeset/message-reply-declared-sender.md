---
"@agentproto/runtime": minor
---

`message_reply` now works from a Claude Desktop conversation. The shared `claude-desktop` caller is not the row that received the message, so the original was never found (`unknown_message`). The tool accepts `declaredSender: "cc:<id>"` (same rules as `message_send`) to look the original up under that row, and the error now says how to reply.
