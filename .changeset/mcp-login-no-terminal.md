---
"@agentproto/runtime": minor
---

Connect an imported OAuth MCP server without a terminal. New tools `mcp_login_start`, `mcp_login_complete` and `mcp_login_cancel`, and operator routes `POST /mcps/login`, `POST /mcps/login/:id/complete`, `DELETE /mcps/login/:id`: start returns the authorization link and a `loginId`; the connection ends through the loopback redirect or the address the person pasted. A session is time-limited, single-use, cancellable, and independent of any other; no code, state or token appears in a response or a log. When an imported server is not connected, `auth_required` (MCP app host) and `mcp_imported_status` now carry the alias and a sentence telling the agent to ask the person to connect it.
