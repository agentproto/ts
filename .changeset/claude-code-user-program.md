---
"@agentproto/adapter-claude-code": minor
"@agentproto/harness": minor
"@agentproto/runtime": minor
---

A claude-code session on your own Claude login now runs the `claude` program you installed, not the copy bundled with the Agent SDK (`CLAUDE_CODE_EXECUTABLE`). If it is missing or older than 2.1.327, the start fails and says what to run. API keys, stored tokens, gateways, confined sessions, remote boxes and sessions without built-in tools keep the bundled copy. The session descriptor's new `program` field says which one runs, and why.

Adapter manifests can declare this with `userProgram`.
