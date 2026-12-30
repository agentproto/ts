---
"@agentproto/adapter-claude-code": minor
"@agentproto/cli": minor
"@agentproto/harness": minor
"@agentproto/runtime": minor
"@agentproto/workflow-runtime": minor
---

Agent cards can declare `metadata.agentproto.nativeTools: web-search`, keeping web search as the session's only built-in tool. Claude Code starts with `tools: ["WebSearch"]` (not `WebFetch`, files, shell or sub-agents), allows `WebSearch` in its settings so no permission prompt stops an unattended session, and keeps `strictMcpConfig: true`; every other harness refuses the mode with `native_tools_unenforceable`. The restriction stays with the session across restart, resume, continuation and handoff, and a child of a `none` session stays `none`. Older daemons refuse the new value as `agent_native_tools_invalid`.
