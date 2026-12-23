---
"@agentproto/runtime": minor
---

A session's tool restrictions now follow the session, not the URL of its MCP mount. The spawn records on the session descriptor which tools its role denies, which tools its agent declares and which surface profile it runs on. The `/mcp` gateway and `POST /apps/:appId/tool-call` apply them for the resolved caller session even when the request carries no `?denyTools=`, `?allowTools=` or `?profile=` parameter. A URL can only narrow them further. Sessions created before this change, anonymous local callers and external clients behave as before.
