---
"@agentproto/runtime": patch
---

Apply an import's allowed tools to calls made from apps: `mcp_app_tool_call` to an imported server now gets the same decision as `mcp_imported_call` (the import's `allowTools`, then the call guard, for the session that makes the call), and `mcp_app_ui_index` / `mcp_app_ui_read` only show the allowed tools.
