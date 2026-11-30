---
"@agentproto/runtime": minor
---

Rich Telegram approval requests (preview presentation "webview", or files the chat does not receive) now open the authenticated approval page through a single Voir button, and the page decides through the same engine; a truncated card keeps Approve/Refuse and adds Voir. With no page configured, the page form fails closed and the full request goes out in successive messages closed by the native Approve/Refuse (announce receipt `approval-page-unavailable`), capped at eight messages with an honest notice for whatever is left out.
