---
"@agentproto/adapter-claude-code": patch
"@agentproto/cli": patch
"@agentproto/runtime": patch
"@agentproto/workflow": patch
"@agentproto/worktree": patch
---

Group the runtime's tool framework into `tools/` and its authorization model into `permissions/`. Pure move: no behaviour change, no shim at the old paths; the internal import paths in the CLI, the Claude Code adapter and two reference docs follow the new locations.
