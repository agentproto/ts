---
"@agentproto/runtime": patch
---

Preserve HTTP status codes in imported MCP transport error messages so 401s are recognized even with an empty response body, and treat HTTP 403 as a refused action on a kept connection instead of an authentication or connection failure (including naming a missing scope when the response advertises `insufficient_scope`).
