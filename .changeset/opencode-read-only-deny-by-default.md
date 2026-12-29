---
"@agentproto/harness": patch
---

The `read-only` posture of an OpenCode session now refuses everything by default and allows only `read`, `glob`, `grep` and `list`. It used to name only `edit` and `bash`, which left OpenCode's `execute` tool free to call an MCP server's tools and write a file.
