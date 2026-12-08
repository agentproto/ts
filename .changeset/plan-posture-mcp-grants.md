---
"@agentproto/harness": patch
---

A claude-code session in plan or read-only posture can use an MCP tool the operator granted by name in `defaults.permissionGrants` (an `mcp__<server>__<tool>` or `mcp__<server>` rule). Since the plan handler rejects every non-read request, such a tool, whose ACP kind is `other`, was refused even when granted, so a read-only agent could not call its own mounted tools. A Bash, Write or Edit rule never approves a request in plan.
