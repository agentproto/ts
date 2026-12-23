---
"@agentproto/runtime": patch
---

The daemon's own read-only tools are now announced to MCP clients with the annotation `readOnlyHint: true`, so a read-only harness session can call them (it refused every tool not announced as a read, `session_list` included). One list, `READ_ONLY_HINT_TOOLS`, names them (session, transcript, task, policy, workflow, cron, memory and similar listings); a registration proxy applies it, and a registration that sets its own `readOnlyHint` is left alone. Each listed tool was read first and is also a declared no-effect action, which the action gate reads before the hint, so its answer does not change and no `unclassified` refusal is lifted; a test keeps the list, the action declarations and the tool docs in step. Tools that reach outside the machine, probe, acknowledge or consume, or can return a secret or operator-reserved data stay out.
