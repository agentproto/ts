---
"@agentproto/runtime": minor
---

A session's tool restrictions now follow the session, not the URL of its MCP mount. The spawn records on the session descriptor which tools its role denies, which tools its agent declares and which surface profile it runs on. A denied tool name is refused on `/mcp`, on every tool of `POST /apps/:appId/tool-call` (including an app's `ui.tools`) and on `app_tool_call`, even when the request carries no `?denyTools=` parameter. The declared allowlist holds on `/mcp` and on an app's `exposes.tools`, and the profile on `/mcp` only. A URL can only narrow them further. Sessions created before this change, anonymous local callers and external clients behave as before.
