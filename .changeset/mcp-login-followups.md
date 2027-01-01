---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Share MCP secret-URL detection between `/mcps/login` and `mcp add`, check the import before the keychain store, and narrow failed-login rollback to the fields that login changed.
