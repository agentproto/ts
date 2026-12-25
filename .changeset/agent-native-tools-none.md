---
"@agentproto/harness": minor
"@agentproto/runtime": minor
"@agentproto/workflow-runtime": minor
"@agentproto/cli": minor
"@agentproto/adapter-claude-code": minor
"@agentproto/adapter-codex": minor
"@agentproto/adapter-opencode": minor
---

An agent card can now say that its agent has none of the coding agent's built-in tools, only the daemon tools it lists: `metadata.agentproto.nativeTools: none`, next to a `tools` list. The daemon starts Claude Code, Codex and OpenCode that way and refuses any harness, or any harness version, that cannot do it (`native_tools_unenforceable`). The setting stays with the session on a restart, a resume, a continuation and a handoff.
