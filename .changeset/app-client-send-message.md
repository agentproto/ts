---
"@agentproto/app-client": minor
"@agentproto/runtime": minor
---

`connectMcpApp()` connections gain `sendMessage(text, { preferDraft })` (`ui/message`) and `canDraftMessage()`. The call resolves with the mode really used, `"draft"` (text left in the composer, on hosts that advertise `openai/message.draft`) or `"send"`, and rejects with `McpMessageError` for empty or over-limit text (default 8000 UTF-16 code units, `maxMessageLength` option) or when no host can receive it. The bridge type gains optional `sendMessage` and `getHostCapabilities`. The `window.McpApp` bridge the runtime injects now forwards `_meta` on `ui/message` and exposes `getHostCapabilities()` (the `ui/initialize` result's `hostCapabilities`).
