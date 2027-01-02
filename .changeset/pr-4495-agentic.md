---
"@agentproto/auth": patch
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

Isolate test runs from the developer's own `~/.agentproto` (temp HOME per test file, fs guard, run-scoped temp root).
