---
"@agentproto/runtime": minor
---

The daemon now tells a page what its caller may do. The owner-opening `key` and `session-link` answers, `link-auth` and a new
`POST /apps/:appId/open/telegram/capabilities` route carry a `capabilities` list computed by the same functions that judge real calls, and the page
bridge exposes `window.McpApp.capabilities()`. The list is display information only: every call is judged as before.
