---
"@agentproto/runtime": patch
"@agentproto/plugin-local-browser": patch
---

Isolate MCP import fixtures from the user registry, back up entries before removal, and require confirmation when an active session mounts a removed import. Run imported stdio servers from their configured or registered workspace directory.
The local browser plugin follows the same registry path and backs it up before reducing the import list.
