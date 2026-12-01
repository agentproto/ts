---
"@agentproto/adapter-claude-code": patch
"@agentproto/adapter-claude-code-cloud": patch
"@agentproto/adapter-claude-sdk": patch
"@agentproto/adapter-codex": patch
"@agentproto/adapter-copilot-cli": patch
"@agentproto/adapter-gemini": patch
"@agentproto/adapter-mastra": patch
"@agentproto/adapter-mastra-agent": patch
"@agentproto/adapter-mastra-controller": patch
"@agentproto/adapter-mastracode": patch
"@agentproto/adapter-mastracode-inprocess": patch
"@agentproto/adapter-openclaw": patch
"@agentproto/adapter-opencode": patch
"@agentproto/adapter-pi": patch
"@agentproto/app": patch
"@agentproto/apps": patch
"@agentproto/bridge": patch
"@agentproto/harness": patch
"@agentproto/workflow-mastra": patch
---

Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
