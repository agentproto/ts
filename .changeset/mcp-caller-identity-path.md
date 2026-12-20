---
"@agentproto/runtime": patch
---

Preserve the caller session identity on daemon MCP mounts when an HTTP MCP client drops the URL query string. The gateway now also accepts the caller identity carried in the mount path, and self-mounts emit the identity in the path, query, and header so child sessions stay attached to their parent.
