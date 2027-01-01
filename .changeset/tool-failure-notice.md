---
"@agentproto/runtime": patch
---

Add a configurable repeated-tool-failure notice: when the same tool fails with the same error class several times in a row in one turn, the session records the streak, emits a session event, and sends one notice telling the agent to change approach instead of retrying.
