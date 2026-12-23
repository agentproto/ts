---
"@agentproto/runtime": patch
---

The daemon's own read-only tools are now announced to MCP clients with the annotation `readOnlyHint: true`, so a read-only harness session can call them (it refused every tool not announced as a read, even a plain state read such as `session_tree`). One list, `READ_ONLY_HINT_TOOLS`, names them (session tree, usage, context status, follows, roles, imported skills, permission explanation and tool help); a registration proxy applies it, and a registration that sets its own `readOnlyHint` is left alone. Each listed tool was read first and is also a declared no-effect action, which the action gate reads before the hint, so its answer does not change and no `unclassified` refusal is lifted; a test keeps the list, the action declarations and the tool docs in step. Tools that reach outside the machine, probe, acknowledge or consume, or can return a secret or operator-reserved data stay out.

Only listings and states are annotated: a tool whose answer can carry text from a conversation, a command output, a memory, an artifact or a report (including through a `full` mode) stays out, so a read-only session still cannot read other sessions' content; that needs a rule written for the agent.

The annotation also survives deferred tool loading (`tools/list` and `tool_search` carry `annotations`) and is applied on the scoped `/mcp/orchestrator` surface as well.
