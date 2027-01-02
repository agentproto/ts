---
"@agentproto/runtime": patch
---

`agent_start` no longer repeats a `tool_help` pointer on every field; the tool
description states it once. No parameter was removed or renamed. Its
declaration is about 6 KB smaller, restoring headroom under the tool-list
budgets of clients that cap them.
