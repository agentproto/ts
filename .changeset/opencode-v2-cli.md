---
"@agentproto/adapter-opencode": patch
"@agentproto/harness": patch
"@agentproto/runtime": patch
---

Use `@opencode/cli@2.5.1` for OpenCode ACP and OpenCode 2 for native terminal launches. Read usage and transcripts from the OpenCode 2 session tables and retain support for OpenCode 1 transcript databases.

Set `AGENTPROTO_OPENCODE_BIN` on the daemon host to use an existing OpenCode 2 executable for ACP.
