---
"@agentproto/runtime": patch
---

`defaults.permissionGrants` now accepts MCP tool names whose server name contains a hyphen (`mcp__web-search__web_search`). The rule pattern refused them, so the config printed a schema warning on every CLI command and such a grant could not be written. A hyphen is allowed after the first character of the name; a leading hyphen, spaces and other punctuation are still refused.
